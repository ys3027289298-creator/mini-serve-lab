# charset

字符集统一与历史编码数据转换。

- 出口层统一写 `charset=utf-8`、按 UTF-8 编码（`encodeUtf8` / `isValidUtf8`）。
- 数据库里历史 GBK 字段在读入时用 `decodeGbk` / `decodeLegacy` 转成字符串，
  再由统一出口编码成 UTF-8，避免「声明 utf-8、写出 GBK 字节」的乱码。
- `convertLegacyRow` / `convertLegacyRows` 处理单行与整表（含三万行级别的批量转换）。

`node --test` 跑自检。
