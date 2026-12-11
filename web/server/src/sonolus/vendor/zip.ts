import { crc32, deflateRawSync } from 'node:zlib';

/**
 * 最小 zip **写入器**（只写不读）。
 *
 * Sonolus 的 `EffectItem.audio` 是一个装着若干音频文件的 zip —— 官方那套音效包
 * （`assets/sonolus-defaults/effects/8bit/audio.zip`）用的就是 deflate 条目，这里对齐它。
 * 不引第三方库：zip 的 local header / central directory / EOCD 三段都是定长结构，
 * 条目用内置 zlib 的 `deflateRawSync`（zip 要的是裸 deflate，不带 zlib 头）。
 */

export interface ZipEntry {
    /** 压缩包内的文件名（Sonolus 的 EffectData.clip.filename 就是按它找的） */
    name: string;
    data: Buffer;
}

export function createZip(files: ZipEntry[]): Buffer {
    const parts: Buffer[] = []; // local header + name + 压缩数据，按顺序拼
    const centrals: Buffer[] = [];
    let offset = 0;

    for (const file of files) {
        const name = Buffer.from(file.name, 'utf8');
        const crc = crc32(file.data) >>> 0;
        const raw = deflateRawSync(file.data);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); // local file header 签名
        local.writeUInt16LE(20, 4); // 需要的解压版本 (2.0 = deflate)
        local.writeUInt16LE(0, 6); // 通用标志位
        local.writeUInt16LE(8, 8); // 压缩方式: deflate
        local.writeUInt16LE(0, 10); // 修改时间
        local.writeUInt16LE(0x21, 12); // 修改日期 (1980-01-01，固定值即可)
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(raw.length, 18); // 压缩后
        local.writeUInt32LE(file.data.length, 22); // 原始大小
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28); // 扩展字段长度
        parts.push(local, name, raw);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0); // central directory 签名
        central.writeUInt16LE(20, 4); // 制作版本
        central.writeUInt16LE(20, 6); // 需要版本
        central.writeUInt16LE(0, 8); // 标志位
        central.writeUInt16LE(8, 10); // 压缩方式
        central.writeUInt16LE(0, 12); // 时间
        central.writeUInt16LE(0x21, 14); // 日期
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(raw.length, 20);
        central.writeUInt32LE(file.data.length, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt16LE(0, 30); // 扩展字段
        central.writeUInt16LE(0, 32); // 注释
        central.writeUInt16LE(0, 34); // 起始磁盘号
        central.writeUInt16LE(0, 36); // 内部属性
        central.writeUInt32LE(0, 38); // 外部属性
        central.writeUInt32LE(offset, 42); // 对应 local header 的偏移
        centrals.push(central, name);

        offset += local.length + name.length + raw.length;
    }

    const centralSize = centrals.reduce((n, b) => n + b.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // EOCD 签名
    eocd.writeUInt16LE(0, 4); // 本磁盘号
    eocd.writeUInt16LE(0, 6); // central directory 起始磁盘号
    eocd.writeUInt16LE(files.length, 8); // 本磁盘条目数
    eocd.writeUInt16LE(files.length, 10); // 总条目数
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(offset, 16); // central directory 起始偏移
    eocd.writeUInt16LE(0, 20); // 注释长度

    return Buffer.concat([...parts, ...centrals, eocd]);
}
