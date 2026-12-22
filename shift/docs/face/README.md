# 离线 M2 回放：人脸提示接入（2026-12-22）

本目录给 `phase1/manager`（M2 离线午市回放）提供可选的人脸样本，不依赖板子、网络或云端。

## 用法

```bash
cd shift
SHIFT_FACE=1 npm run manager
```

- 默认读取 `shift/data/face-samples.json`（可用 `SHIFT_FACE_SAMPLES` 改路径）；也可把该路径设为 `faces.json` 形态的已有库，以只读方式复用。
- 回放时钟到达样本的 `atMs` 时，把 `embedding` 送入 `createFaceLibrary().identify(...)`；同一桌次/访问只计一次，第二次到访自动返回「回头客 第 N 次到访」。
- `managerView` 只展示安全摘要：`personId`、`score`、`isReturning`、`visitCount`、`label`；不展示 embedding。
- 人脸提示只给店长看，不派单、不关单、不改回执与业务事实；回放摘要和封存结果（`outputDigest` / `sealDigest`）不因是否有人脸而改变。

## 样本格式

```json
{
  "version": 1,
  "threshold": 0.72,
  "samples": [
    { "atMs": 1765856400000, "tableKey": "T1", "visit": "L01", "embedding": [0.12, 0.98, 0.0] },
    { "atMs": 1765872000000, "tableKey": "T1", "visit": "L04", "embedding": [0.13, 0.99, 0.01] }
  ]
}
```

- `atMs` 为上海时区毫秒时间戳；`tableKey` 为 `T1..T3`；`visit` 建议用 `cycle`（如 `L01`），同一 `cycle` 内重复识别不会重复计次。
- 仅 `atMs` 在回放时间到达时应用；早于回放时间或分支中 `cycle` 不存在的样本不会在下一步凭空出现。
- 样本文件损坏/缺失时忽略人脸提示，回放继续。
