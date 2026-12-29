/*
 * Serial master and slave with a fake serial port:
 * - Master: after a probe (device detection) without an answer, the queue was never processed again. The instance
 *   stopped polling until it was restarted, as a request in the queue has no timeout.
 * - Slave: a request that arrived in pieces, and the first one had 4 or 5 bytes (4 to 6 for FC15/FC16), was thrown
 *   away byte by byte and never answered.
 *
 * The first import of `serialport` in a process counts, so no other test may import the real one.
 */
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { parseDeviceSerialSettings } from '../src/lib/common';
import crc16modbus from '../src/lib/crc16modbus';
import { Master } from '../src/lib/Master';
import ModbusClientSerial from '../src/lib/modbus/transports/modbus-client-serial';
import ModbusServerSerial from '../src/lib/modbus/transports/modbus-server-serial';
import type { Options } from '../src/types';

const noop = (): void => {
    /* silent logger */
};
const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Stands in for `SerialPort`: what the client or server writes is passed to `onWrite` */
class FakeSerialPort extends EventEmitter {
    static last: FakeSerialPort | undefined;
    /** The next port cannot be opened, as if another process holds it */
    static failNext = false;
    /** Settings of every port that was created, e.g. `4800 8none1` */
    static created: string[] = [];
    static openPorts = 0;
    isOpen = false;
    readonly settings: string;
    /** A port that is opened again belongs to the same bus */
    onWrite: (frame: Buffer, port: FakeSerialPort) => void = FakeSerialPort.last?.onWrite || noop;

    constructor(options: { baudRate: number; dataBits: number; parity: string; stopBits: number }) {
        super();
        this.settings = `${options.baudRate} ${options.dataBits}${options.parity}${options.stopBits}`;
        FakeSerialPort.created.push(this.settings);
        FakeSerialPort.last = this;
        const fail = FakeSerialPort.failNext;
        FakeSerialPort.failNext = false;
        setTimeout(() => {
            // two open ports on one device fail in real life too
            if (fail || FakeSerialPort.openPorts) {
                this.emit('error', new Error('Cannot lock port'));
                return;
            }
            this.isOpen = true;
            FakeSerialPort.openPorts++;
            this.emit('open');
        }, 20);
    }

    write(frame: Buffer, cb?: (err?: Error | null) => void): void {
        cb?.(null);
        this.onWrite(frame, this);
    }

    close(cb?: (err?: Error | null) => void): void {
        if (!this.isOpen) {
            // like serialport, and a port that is opening opens anyway
            this.emit('error', new Error('Port is not open'));
            return;
        }
        this.isOpen = false;
        FakeSerialPort.openPorts--;
        cb?.(null);
        setImmediate(() => this.emit('close'));
    }
}

/** Bytes plus their CRC */
function rtu(...bytes: number[]): Buffer {
    const crc = crc16modbus(Buffer.from(bytes));
    return Buffer.from([...bytes, crc & 0xff, crc >> 8]);
}

const logger = {
    debug: noop,
    info: noop,
    silly: noop,
    warn: noop,
    error: noop,
    level: 'info',
} as unknown as ioBroker.Logger;

describe('serial', function () {
    this.timeout(10000);

    // `serialport` is imported by the client and the server when they are created
    const serialPortPath = require.resolve('serialport');
    before(() => {
        require.cache[serialPortPath] = {
            id: serialPortPath,
            filename: serialPortPath,
            loaded: true,
            exports: { SerialPort: FakeSerialPort },
        } as unknown as NodeJS.Module;
    });
    let master: Master | undefined;
    afterEach(() => {
        master?.close();
        master = undefined;
    });

    /** A second device for `startMaster`, with the holding register 10 */
    const noRegisters = { deviceId: 2, blocks: [], config: [] };
    const device2 = {
        disInputs: noRegisters,
        coils: noRegisters,
        inputRegs: noRegisters,
        holdingRegs: {
            deviceId: 2,
            blocks: [{ start: 10, count: 1, startIndex: 0, endIndex: 1 }],
            config: [
                {
                    deviceId: 2,
                    address: 10,
                    _address: 10,
                    type: 'uint16be',
                    len: 1,
                    factor: 1,
                    offset: 0,
                    id: 'holdingRegisters.2.10',
                    fullId: 'modbus.0.holdingRegisters.2.10',
                    poll: true,
                },
            ],
        },
    };

    /** Master that polls the holding registers 10 and 20, each in a block of its own, and its open port */
    async function startMaster(
        onWrite: FakeSerialPort['onWrite'],
        extraConfig: Record<string, unknown> = {},
        extraDevices: Record<number, unknown> = {},
    ): Promise<{ client: any; states: Record<string, unknown[]> }> {
        const states: Record<string, unknown[]> = {};
        const adapter = {
            namespace: 'modbus.0',
            common: {},
            log: logger,
            setTimeout: (cb: () => void, ms: number): NodeJS.Timeout => setTimeout(cb, ms),
            clearTimeout: (timer: NodeJS.Timeout): void => clearTimeout(timer),
            setState: (id: string, val: unknown) => {
                (states[id] ||= []).push(val);
            },
            getStatesAsync: () => Promise.resolve({}),
        } as unknown as ioBroker.Adapter;
        const config = [10, 20].map(address => ({
            deviceId: 1,
            address,
            _address: address,
            type: 'uint16be',
            len: 1,
            factor: 1,
            offset: 0,
            id: `holdingRegisters.${address}`,
            fullId: `modbus.0.holdingRegisters.${address}`,
            poll: true,
        }));
        const empty = { deviceId: 1, blocks: [], config: [] };
        master = new Master(
            {
                config: { type: 'serial', serial: { comName: 'fake' }, timeout: 500, poll: 30, round: 1, recon: 1000, ...extraConfig },
                devices: {
                    1: {
                        disInputs: empty,
                        coils: empty,
                        inputRegs: empty,
                        holdingRegs: {
                            deviceId: 1,
                            blocks: config.map((reg, i) => ({
                                start: reg.address,
                                count: 1,
                                startIndex: i,
                                endIndex: i + 1,
                            })),
                            config,
                        },
                    },
                    ...extraDevices,
                },
                objects: {},
            } as unknown as Options,
            adapter,
        );
        FakeSerialPort.last = undefined;
        master.start();
        // the port is created asynchronously, and `open` comes after it
        const lastPort = (): FakeSerialPort | undefined => FakeSerialPort.last;
        while (!lastPort()) {
            await wait(0);
        }
        lastPort()!.onWrite = onWrite;
        return { client: (master as unknown as { modbusClient: any }).modbusClient, states };
    }

    it('master: polls on after a probe that is not answered', async () => {
        let reads = 0;
        const { client } = await startMaster((frame, port) => {
            // register 99 does not exist, the device is silent
            if (frame.readUInt16BE(2) !== 99) {
                reads++;
                setTimeout(() => port.emit('data', rtu(1, 3, 2, 0, 7)), 2);
            }
        });
        await wait(200);
        assert.ok(reads > 2, `${reads} reads before the probe`);

        await assert.rejects(client.readHoldingRegisters(1, 99, 1, { probe: true, timeout: 50 }), /timeout/);
        const answered = reads;
        await wait(400);
        assert.ok(reads > answered + 2, `${reads - answered} reads after the probe`);
    });

    it('master: does not take a late answer to a probe for the answer to the next request', async () => {
        const { client, states } = await startMaster((frame, port) => {
            // every register has its address as value
            const address = frame.readUInt16BE(2);
            setTimeout(() => port.emit('data', rtu(1, 3, 2, 0, address)), address === 99 ? 130 : 10);
        });
        await wait(200);
        await assert.rejects(client.readHoldingRegisters(1, 99, 1, { probe: true, timeout: 100 }), /timeout/);
        const { register } = await client.readHoldingRegisters(1, 20, 1);
        assert.deepStrictEqual(register, [20]);
        await wait(300);
        assert.deepStrictEqual([...new Set(states['holdingRegisters.10'])], [10]);
        assert.deepStrictEqual([...new Set(states['holdingRegisters.20'])], [20]);
    });

    describe('devices with different serial settings', () => {
        const WALLBOX = '19200 8even1';
        const STATION = '4800 8none1';
        const ofUnit: Record<number, string> = { 1: WALLBOX, 2: STATION };
        const deviceTimeouts = { 2: { baudRate: 4800, parity: 'none' as const } };
        let client: ModbusClientSerial | undefined;
        let events: string[];
        let writes: string[];

        /** A device answers only if the port is open with its settings. Every register has its address as value */
        const bus: FakeSerialPort['onWrite'] = (frame, port) => {
            assert.ok(port.isOpen, 'write to a port that is not open');
            writes.push(`${frame[0]}: ${port.settings}`);
            if (port.settings === ofUnit[frame[0]]) {
                setTimeout(() => port.emit('data', rtu(frame[0], 3, 2, 0, frame.readUInt16BE(2))), 2);
            }
        };

        async function startClient(): Promise<ModbusClientSerial> {
            await wait(30);
            assert.strictEqual(FakeSerialPort.openPorts, 0, 'a port of the last test is open');
            FakeSerialPort.created = [];
            FakeSerialPort.last = undefined;
            events = [];
            writes = [];
            client = new ModbusClientSerial({
                serial: { portName: 'fake', baudRate: 19200, parity: 'even' },
                logger,
                timeout: 200,
                deviceTimeouts,
            });
            for (const event of ['connect', 'close', 'error']) {
                client.on(event, () => events.push(event));
            }
            await new Promise<void>(resolve => client!.once('connect', () => resolve()));
            FakeSerialPort.last!.onWrite = bus;
            return client;
        }
        afterEach(() => {
            client?.close();
            client = undefined;
        });

        const read = async (unit: number, address: number): Promise<number[]> =>
            (await client!.readHoldingRegisters(unit, address, 1)).register;

        it('opens the port again only for a device with other settings, without `close` and `connect`', async () => {
            await startClient();
            for (const [unit, address] of [
                [1, 4],
                [1, 5],
                [2, 6],
                [2, 7],
                [1, 8],
            ]) {
                assert.deepStrictEqual(await read(unit, address), [address]);
            }
            assert.deepStrictEqual(FakeSerialPort.created, [WALLBOX, STATION, WALLBOX]);
            assert.deepStrictEqual(events, ['connect']);
        });

        it('sends the requests of the queue one after the other', async () => {
            await startClient();
            const values = await Promise.all([read(2, 1), read(1, 2), read(2, 3), read(1, 4)]);
            assert.deepStrictEqual(values, [[1], [2], [3], [4]]);
        });

        it('goes on with the other device after a probe that is not answered', async () => {
            await startClient();
            await assert.rejects(client!.readHoldingRegisters(3, 1, 1, { probe: true }), /timeout/);
            assert.deepStrictEqual(await read(2, 2), [2]);
            assert.deepStrictEqual(events, ['connect']);
        });

        it('sends no request that timed out while the port was opened again', async () => {
            const serial = await startClient();
            await assert.rejects(serial.readHoldingRegisters(2, 1, 1, { probe: true, timeout: 5 }), /timeout/);
            assert.deepStrictEqual(await read(1, 2), [2]);
            assert.deepStrictEqual(writes, [`1: ${WALLBOX}`]);
        });

        for (const delay of [0, 10, 25]) {
            it(`leaves no port open when it is closed ${delay} ms after the start of a switch`, async () => {
                const serial = await startClient();
                const request = assert.rejects(read(2, 1), /connection closed/);
                await wait(delay);
                serial.close();
                await request;
                await wait(60);
                assert.strictEqual(FakeSerialPort.openPorts, 0);
                assert.deepStrictEqual(events, ['connect', 'close']);
                assert.deepStrictEqual(writes, []);
                // the reconnect of the master
                serial.connect();
                await new Promise<void>(resolve => serial.once('connect', () => resolve()));
                assert.deepStrictEqual(await read(2, 3), [3]);
            });
        }

        it('reports a lost connection if the port cannot be opened again, and can reconnect', async () => {
            const serial = await startClient();
            FakeSerialPort.failNext = true;
            await assert.rejects(read(2, 1), /connection closed/);
            assert.deepStrictEqual(events, ['connect', 'error', 'close']);
            serial.connect();
            await new Promise<void>(resolve => serial.once('connect', () => resolve()));
            assert.deepStrictEqual(await read(2, 3), [3]);
        });

        it('master: polls both devices', async () => {
            writes = [];
            const { states } = await startMaster(
                bus,
                { serial: { comName: 'fake', baudRate: 19200, parity: 'even' }, deviceTimeouts, multiDeviceId: true },
                { 2: device2 },
            );
            await wait(500);
            assert.deepStrictEqual([...new Set(states['holdingRegisters.10'])], [10]);
            assert.deepStrictEqual([...new Set(states['holdingRegisters.2.10'])], [10]);
        });

        it('takes valid settings from the configuration, also as a string', () => {
            assert.deepStrictEqual(
                parseDeviceSerialSettings({
                    baudRate: '4800',
                    dataBits: '8',
                    stopBits: 1.5,
                    parity: 'none',
                    timeout: 5,
                }),
                { baudRate: 4800, dataBits: 8, stopBits: 1.5, parity: 'none' },
            );
            for (const raw of [
                undefined,
                null,
                {},
                { baudRate: '', dataBits: null, stopBits: '', parity: '' },
                { baudRate: 'fast', dataBits: 9, stopBits: 3, parity: 'x' },
            ]) {
                assert.deepStrictEqual(parseDeviceSerialSettings(raw), {});
            }
        });
    });

    const requests: [string, Buffer][] = [
        ['FC3', rtu(1, 3, 0, 0, 0, 2)],
        ['FC6', rtu(1, 6, 0, 0, 0, 5)],
        ['FC16', rtu(1, 16, 0, 0, 0, 1, 2, 0, 9)],
    ];
    for (const [name, request] of requests) {
        it(`slave: answers a ${name} request that arrives in two pieces`, async () => {
            const server = new ModbusServerSerial({
                logger,
                serial: { portName: 'fake' },
                deviceId: 1,
                units: { 1: { holding: Buffer.alloc(20) } },
            });
            try {
                await wait(50);
                const port = FakeSerialPort.last!;
                let answers = 0;
                port.onWrite = () => answers++;
                for (let first = 1; first < request.length; first++) {
                    port.emit('data', request.subarray(0, first));
                    await wait(2);
                    port.emit('data', request.subarray(first));
                    await wait(5);
                    assert.strictEqual(answers, first, `first piece with ${first} byte(s)`);
                }
            } finally {
                server.close();
            }
        });
    }

    it('slave: finds the request behind other bytes', async () => {
        const server = new ModbusServerSerial({
            logger,
            serial: { portName: 'fake' },
            deviceId: 1,
            units: { 1: { holding: Buffer.alloc(20) } },
        });
        try {
            await wait(50);
            const port = FakeSerialPort.last!;
            let answers = 0;
            port.onWrite = () => answers++;
            // the frame of another device, the start of a frame for this one, an unknown function code
            port.emit('data', rtu(2, 3, 0, 0, 0, 2));
            port.emit('data', Buffer.from([1, 3, 0, 0]));
            port.emit('data', rtu(1, 3, 0, 0, 0, 2));
            await wait(10);
            port.emit('data', Buffer.from([1, 99, 0, 0]));
            port.emit('data', rtu(1, 3, 0, 0, 0, 2));
            await wait(10);
            assert.strictEqual(answers, 2);
            // 00 10 and the CRC at the end of a request to another device look like the start of a write (FC16)
            port.emit('data', rtu(2, 3, 0, 0, 0, 16));
            port.emit('data', rtu(1, 3, 4, 0x4c, 0, 2));
            await wait(10);
            assert.strictEqual(answers, 3);
        } finally {
            server.close();
        }
    });
});
