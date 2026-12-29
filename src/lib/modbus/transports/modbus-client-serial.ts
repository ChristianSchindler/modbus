import crc16modbus from '../../crc16modbus';
import Put from '../../Put';
import ModbusClientCore from '../modbus-client-core';
import { logFrame } from '../frameLog';
import type SerialPort from 'serialport';
import type { DeviceSerialSettings } from '../../../types';
let SerialPortClass: any;

function toStrArray(buf: Buffer): string {
    if (!buf?.length) {
        return '';
    }
    let text = '';
    for (let i = 0; i < buf.length; i++) {
        text += (text ? ',' : '') + buf[i];
    }
    return text;
}

/** Short text of serial settings, e.g. `4800 8N1` */
function describeSettings(s: Required<DeviceSerialSettings>): string {
    return `${s.baudRate} ${s.dataBits}${s.parity[0].toUpperCase()}${s.stopBits}`;
}

/** Silence between two frames in ms: 3.5 characters, fixed above 19200 baud, plus 1 ms as timers are not exact */
function frameGap(s: Required<DeviceSerialSettings>): number {
    const bits = 1 + s.dataBits + (s.parity === 'none' ? 0 : 1) + s.stopBits;
    return (s.baudRate > 19200 ? 1.75 : (3500 * bits) / s.baudRate) + 1;
}

export default class ModbusClientSerial extends ModbusClientCore {
    private buffer = Buffer.alloc(0);
    private serialPort: SerialPort.SerialPort | null = null;
    private readonly unitId: number;
    private ready: Promise<void>;

    private readonly serial: {
        portName: string;
        baudRate?: number;
        dataBits?: 5 | 6 | 7 | 8;
        stopBits?: 1 | 1.5 | 2;
        parity?: 'none' | 'even' | 'mark' | 'odd' | 'space';
    };
    private readonly deviceSettings: { [unitId: number]: DeviceSerialSettings };
    /** The settings `serialPort` was opened with */
    private portSettings: Required<DeviceSerialSettings> | null = null;
    /** The request that waits until the port is open with the settings of its device, see `#switchSettings` */
    private waitingRequest: { settings: Required<DeviceSerialSettings>; frame: Buffer } | null = null;

    constructor(options: {
        serial: {
            portName: string;
            baudRate?: number;
            dataBits?: 5 | 6 | 7 | 8;
            stopBits?: 1 | 1.5 | 2;
            parity?: 'none' | 'even' | 'mark' | 'odd' | 'space';
        };
        unitId?: number;
        logger: ioBroker.Logger;
        timeout?: number;
        deviceTimeouts?: { [unitId: number]: { timeout?: number; waitTime?: number } & DeviceSerialSettings };
    }) {
        super(options);
        this.setState('init');
        this.unitId = options.unitId || 1;

        this.serial = options.serial;
        this.deviceSettings = options.deviceTimeouts || {};
        this.ready = import('serialport')
            .then(sp => {
                SerialPortClass = sp.SerialPort;

                this.on('send', this.#onSend);
            })
            .then(() => this.connect());
    }

    #onOpen = (): void => {
        this.emit('connect');
        this.setState('ready');
    };

    #onClose = (): void => {
        // Discard any half-received frame so a reconnect starts clean (issue #594)
        this.buffer = Buffer.alloc(0);
        this.emit('close');
        this.setState('closed');
    };

    #onData = (data: Buffer): void => {
        this.buffer = Buffer.concat([this.buffer, data]);

        while (this.buffer.length > 4) {
            // 1. there is no mbap
            // 2. extract pdu

            // 0 - device ID
            // 1 - Function CODE
            // 2 - Bytes length
            // 3.. Data
            // checksum.(2 bytes
            let len;
            let pdu;
            // if response for write
            if (this.buffer[1] === 5 || this.buffer[1] === 6 || this.buffer[1] === 15 || this.buffer[1] === 16) {
                if (this.buffer.length < 8) {
                    break;
                }
                pdu = this.buffer.slice(0, 8); // 1 byte device ID + 1 byte FC + 2 bytes address + 2 bytes value + 2 bytes CRC
            } else if (this.buffer[1] > 0 && this.buffer[1] < 5) {
                len = this.buffer[2];

                if (this.buffer.length < len + 5) {
                    break;
                }

                pdu = this.buffer.slice(0, len + 5); // 1 byte deviceID + 1 byte FC + 1 byte length  + 2 bytes CRC
            } else if (this.buffer[1] & 0x80) {
                // Exception response, 5 bytes: unit, FC | 0x80, exception code, CRC. The client core rejects
                // the request with the exception, as over TCP. Dropping it here made the request wait for its
                // timeout, so an exception looked like a device that does not answer.
                pdu = this.buffer.slice(0, 5);
            } else {
                // unknown function code
                this.log.error(
                    `unknown function code: 0x${this.buffer[1].toString(16)}, 0x${this.buffer[2].toString(16)}`,
                );
                logFrame(this.log, 'rsp', this.buffer, { rtu: true });
                // reset buffer and try again
                this.buffer = Buffer.alloc(0);
                break;
            }

            // Log the complete raw frame (unit + PDU + CRC) as it arrives on the wire, also with a wrong CRC.
            logFrame(this.log, 'rsp', pdu, { rtu: true });

            if (!crc16modbus(pdu)) {
                /* PDU is valid if CRC across whole PDU equals 0, else ignore and do nothing */
                // The client core drops an answer from another unit than the pending request was sent to
                // emit data event and let the
                // listener handle the pdu
                this.emit('data', pdu.slice(1, pdu.length - 2), pdu[0]);
            } else {
                this.log.error(`Wrong CRC for frame: ${toStrArray(pdu)}`);
                // reset buffer and try again
                this.buffer = Buffer.alloc(0);
                break;
            }
            this.buffer = this.buffer.slice(pdu.length, this.buffer.length);
        }
    };

    #onError = (err: string): boolean => this.emit('error', err);

    #onSend = (pdu: Buffer, unitId: number): void => {
        const unit = (unitId === undefined ? this.unitId : unitId) || 0;
        const pkt = new Put().word8(unit).put(pdu);
        const buf = pkt.buffer();
        const crc16 = crc16modbus(buf);
        if (this.serialPort) {
            // Leftover bytes, e.g. of a late answer, do not belong to this request. No connect() here: it sets the
            // state to `connect`, and after an unanswered probe the queue was never processed again
            this.buffer = Buffer.alloc(0);
        } else {
            this.connect();
        }

        const frame = pkt.word16le(crc16).buffer();
        const settings = this.#settingsOf(unit);
        if (
            this.waitingRequest ||
            (this.portSettings && describeSettings(settings) !== describeSettings(this.portSettings))
        ) {
            this.#switchSettings(settings, frame);
        } else {
            this.#write(frame);
        }
    };

    #write(frame: Buffer): void {
        logFrame(this.log, 'req', frame, { rtu: true });
        this.serialPort?.write(frame, err => err && this.emit('error', err));
    }

    /** The settings of a device, or the global ones without a unit ID */
    #settingsOf(unitId?: number): Required<DeviceSerialSettings> {
        const device = unitId === undefined ? undefined : this.deviceSettings[unitId];
        return {
            baudRate: device?.baudRate || this.serial.baudRate || 9600, // the most are working with 9600
            dataBits: device?.dataBits || this.serial.dataBits || 8,
            stopBits: device?.stopBits || this.serial.stopBits || 1,
            parity: device?.parity || this.serial.parity || 'none',
        };
    }

    /**
     * Devices with different serial settings on one bus: open the port again with the settings of the device, then
     * send. It is no lost connection, so there is no `close` and no `connect`.
     */
    #switchSettings(settings: Required<DeviceSerialSettings>, frame: Buffer): void {
        const isSwitching = !!this.waitingRequest;
        // A request that is already waiting has timed out: only the last one is sent
        this.waitingRequest = { settings, frame };
        if (!isSwitching) {
            this.log.debug(`switch serial ${this.serial.portName} to ${describeSettings(settings)}`);
            this.serialPort?.close();
        }
    }

    #onSwitched = (): void => {
        const port = this.serialPort;
        setTimeout(() => {
            const request = this.waitingRequest;
            // closed in the meantime
            if (!request || this.serialPort !== port) {
                return;
            }
            this.waitingRequest = null;
            // not `waiting`: the request has timed out
            if (this.inState('waiting')) {
                if (describeSettings(request.settings) === describeSettings(this.portSettings!)) {
                    this.#write(request.frame);
                } else {
                    this.#switchSettings(request.settings, request.frame);
                }
            }
        }, frameGap(this.portSettings!));
    };

    #openPort(settings: Required<DeviceSerialSettings>, onOpen: () => void): void {
        this.log.debug(`connect to serial ${this.serial.portName} with ${describeSettings(settings)}`);

        const port: SerialPort.SerialPort = new SerialPortClass({ path: this.serial.portName, ...settings });
        this.serialPort = port;
        this.portSettings = settings;

        port.on('open', () => {
            if (this.serialPort === port) {
                onOpen();
            } else {
                // close() came while the port was opening, and only an open port can be closed
                port.close();
            }
        });
        port.on('close', () => {
            if (this.waitingRequest && this.serialPort === port) {
                this.#openPort(this.waitingRequest.settings, this.#onSwitched);
            } else {
                this.#onClose();
            }
        });
        port.on('data', this.#onData);
        port.on('error', (err: any) => {
            this.#onError(err);
            if (this.waitingRequest && this.serialPort === port) {
                // The port could not be opened again: now the connection is lost
                this.close();
                this.#onClose();
            }
        });
    }

    connect(): void {
        this.setState('connect');

        // Start every (re)connection with a clean receive buffer
        this.buffer = Buffer.alloc(0);

        void this.ready.then(() => {
            if (!this.serialPort) {
                const serial = this.serial;

                if (!serial.portName) {
                    throw new Error('No portname.');
                }

                // TODO: flowControl - ['xon', 'xoff', 'xany', 'rtscts']

                // TODO: settings - ['brk', 'cts', 'dtr', 'dts', 'rts']

                this.#openPort(this.#settingsOf(), this.#onOpen);
            }
        });
    }

    reconnect(): void {}

    close(): void {
        this.waitingRequest = null;
        if (this.serialPort) {
            // A port that is opening is closed as soon as it is open, see `#openPort`
            if (this.serialPort.isOpen) {
                this.serialPort.close();
            }
            this.serialPort = null;
        }
    }
}
