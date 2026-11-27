// Minimal ZIP writer. Entries are stored without compression: PNGs are already
// compressed, so deflating them again would cost time and save almost nothing.

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

export function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// entries: [{name, data: Blob | Uint8Array, crc, size}] -> Blob (application/zip)
export function makeZip(entries, date = new Date()) {
  if (entries.length > 0xFFFF) throw new Error('Too many files for a ZIP');
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const encoder = new TextEncoder();
  const body = [];
  const directory = [];
  let offset = 0;

  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034B50, true); // local file header signature
    local.setUint16(4, 20, true);         // version needed to extract
    local.setUint16(8, 0, true);          // method 0 = stored
    local.setUint16(10, time, true);
    local.setUint16(12, day, true);
    local.setUint32(14, entry.crc, true);
    local.setUint32(18, entry.size, true); // compressed size
    local.setUint32(22, entry.size, true); // uncompressed size
    local.setUint16(26, name.length, true);
    body.push(local, name, entry.data);

    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014B50, true); // central directory signature
    central.setUint16(4, 20, true);         // version made by
    central.setUint16(6, 20, true);         // version needed to extract
    central.setUint16(12, time, true);
    central.setUint16(14, day, true);
    central.setUint32(16, entry.crc, true);
    central.setUint32(20, entry.size, true);
    central.setUint32(24, entry.size, true);
    central.setUint16(28, name.length, true);
    central.setUint32(42, offset, true);    // where this entry's local header starts
    directory.push(central, name);

    offset += 30 + name.length + entry.size;
    if (offset > 0xFFFFFFFF) throw new Error('ZIP would exceed 4 GiB');
  }

  const directorySize = directory.reduce((sum, part) => sum + part.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054B50, true); // end of central directory signature
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Blob([...body, ...directory, end], {type: 'application/zip'});
}
