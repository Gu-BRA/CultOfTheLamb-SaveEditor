const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

function load(name) {
    const sourcePath = path.resolve(__dirname, '../utils', `${name}.ts`);
    const compiled = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const loaded = new Module(sourcePath, module);
    loaded.filename = sourcePath; loaded.paths = module.paths;
    const localRequire = loaded.require.bind(loaded);
    loaded.require = id => id === './mp-field-map' ? load('mp-field-map') : localRequire(id);
    loaded._compile(compiled, sourcePath);
    return loaded.exports;
}
const { decodeMpSave, encodeMpSave } = load('mp-codec');
const { DM_NAME_TO_KEY: DM, DM_MAX_KEY, FI_NAME_TO_KEY: FI, FI_MAX_KEY } = load('mp-field-map');
const { decode, encode, ExtData } = require('@msgpack/msgpack');
const lz4 = require('lz4js');

const f32 = value => { const b = Buffer.alloc(5); b[0] = 0xca; b.writeFloatBE(value, 1); return b; };
// Buffers are pre-encoded msgpack, everything else is encoded normally
function pack(value) {
    if (Buffer.isBuffer(value)) return value;
    if (Array.isArray(value)) {
        const n = value.length;
        const head = Buffer.from(n < 16 ? [0x90 | n] : [0xdc, n >> 8, n & 255]);
        return Buffer.concat([head, ...value.map(pack)]);
    }
    return Buffer.from(encode(value));
}
const intMap = (key, value) => Buffer.concat([Buffer.from([0x81]), pack(key), pack(value)]);

function makeSave(fields) {
    const root = new Array(DM_MAX_KEY + 1).fill(null);
    for (const [name, value] of Object.entries(fields)) root[DM[name]] = value;
    const inner = pack(root);
    const compressed = new Uint8Array(lz4.compressBound(inner.length));
    const size = lz4.compressBlock(inner, compressed, 0, inner.length, new Uint32Array(65536));
    return encode([new ExtData(98, encode(inner.length)), compressed.subarray(0, size)]);
}
function innerBytes(save) {
    const [header, ...blocks] = decode(save);
    assert.equal(blocks.length, 1);
    const out = new Uint8Array(decode(header.data));
    lz4.decompressBlock(blocks[0], out, 0, blocks[0].length, 0);
    return Buffer.from(out);
}
const follower = (id, level) => {
    const f = new Array(FI_MAX_KEY + 1).fill(null);
    f[FI.ID] = id; f[FI.XPLevel] = level; f[FI.LastPosition] = [f32(1.1), f32(0), f32(-3)];
    return f;
};
const save = () => makeSave({
    DayPreviosulyUsedStructures: intMap(78, 23),
    Followers: [follower(1, 2), follower(2, 3)],
    Objectives: [[0, [f32(12000), 5]], [1, [7, f32(2.5)]]],
});
const roundTrip = (bytes, edit = () => {}) => {
    const { data, rawArray, wireHints } = decodeMpSave(bytes);
    edit(data);
    return encodeMpSave(data, rawArray, wireHints);
};

test('an unedited save keeps identical msgpack data', () => {
    assert.deepEqual(innerBytes(roundTrip(save())), innerBytes(save()));
});

test('editing a follower level changes only that value', () => {
    const before = innerBytes(save());
    const after = innerBytes(roundTrip(save(), data => { data.Followers[1].XPLevel = 100; }));
    assert.equal(after.length, before.length);
    const changed = [...before.keys()].filter(i => before[i] !== after[i]);
    assert.equal(changed.length, 1);
    assert.deepEqual([before[changed[0]], after[changed[0]]], [3, 100]);
});

test('string enum keys written by older editor versions are repaired', () => {
    const broken = makeSave({ DayPreviosulyUsedStructures: { 78: 23 } });
    const fixed = makeSave({ DayPreviosulyUsedStructures: intMap(78, 23) });
    assert.notDeepEqual(innerBytes(broken), innerBytes(fixed));
    assert.deepEqual(innerBytes(roundTrip(broken)), innerBytes(fixed));
});

test('genuine string keys stay strings', () => {
    const bytes = makeSave({ Objectives: [{ 12: 1 }, { name: 2 }] });
    assert.deepEqual(innerBytes(roundTrip(bytes)), innerBytes(bytes));
});

test('float hints are not applied to replaced or shifted entries', () => {
    const { data, rawArray, wireHints } = decodeMpSave(save());
    data.Objectives = [[1, [7, 2.5]], [1, [7, 2.5]]];
    const swapped = decodeMpSave(encodeMpSave(data, rawArray, wireHints));
    // Integer field of the replacement must not have become a float32
    assert.equal(swapped.wireHints.items[DM.Objectives].items[0], undefined);
    data.Objectives = [[1, [7, 2.5]]];
    const removed = decodeMpSave(encodeMpSave(data, rawArray, wireHints));
    assert.equal(removed.wireHints.items[DM.Objectives], undefined);
});
