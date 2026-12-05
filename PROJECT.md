# 直播間情報助理（大肥魚 × DSH × OpenClaw）

把競品／自家直播間的即時情報，用桌寵「大肥魚」以經紀人助理的口吻講給經紀人聽。

- **Mac mini 採集端**：開源 OpenClaw 在本機驅動瀏覽器盯需要跟進的直播間，開播時監測在線人數、送禮觀眾、同時段其他直播間的在線人數，定時截圖並上傳到後台（臨時 tmp_live schema）。設計見 [live-tracking-docs/](live-tracking-docs/)。
- **MacBook 使用端**：開源 DeepSeek Harness（DSH，`dsh web`）＋ 開源桌寵 dsh-pet 的修改版「大肥魚」（本倉庫），用自然語言對話查詢後台情報。
- **模型**：對話、記憶摘要、語音全部使用 DeepSeek（token 由使用者自行配置，不入倉庫）。
- **工程**：整體技術框架由 Claude Code 搭建。

## 大肥魚在原版 dsh-pet 之上新增的能力

- 自然語言查詢公會後台競品數據：先接話，查到後主動冒泡（`src/host/lookup.ts`、`lookup-guild.ts`）
- 經紀人口吻：先講結論，少念欄位；答完不硬補追問
- 長期記憶：最近 N 輪原文 + 滾動摘要 + 事實表，重啟後仍記得（`src/host/memory-notes.ts`）
- 中英雙語自動切換（`src/host/pet-language.ts`）
- 變身男孩「蛋仔 / Eggy」並切換 DeepSeek 男聲（`pet-form.ts`、`voice/form-voice.ts`）
- 頭頂展示直播間今天最新截圖（`src/host/live-shot.ts`）
- 頭頂日漫想法泡泡輸入框、語音合成去重

## 完成度

約 90%。待補：需要跟進的直播間名單與別名、送禮觀眾數據、同時段在線人數的定時採集寫入、後台正式接口與權限；聲紋白名單（sherpa-onnx + 3D-Speaker CAM++）調研中。

## 授權

基於 [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)（MIT），保留原作者提交歷史與 [LICENSE](LICENSE)。
