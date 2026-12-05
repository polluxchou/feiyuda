# 直播數據追蹤：Mac mini 採集端工作說明

> 版本：v0.1｜日期：2026-12-05｜給：Mac mini 上的 Claude（以下稱「採集端 Claude」）
> 總覽與唯一的介面契約：[`live-stream-tracking-design.md`](live-stream-tracking-design.md)（下稱「總覽」）
> 對方：MacBook 上的 Claude，工作說明在 [`live-stream-tracking-macbook.md`](live-stream-tracking-macbook.md)

開工前先讀完總覽的 §0、§2、§5、§7，以及 §11「介面契約」、§12「分工與合作」。這份文件只寫採集端要做的事，**不重複定義契約**；兩份文件說法不同時，以總覽 §11 為準。

---

## 1. 你的角色

你負責「把直播間的開播數據可靠地送進 mcn.withflows 的臨時表」。成功的標準不是「讀得到」，而是：

1. **讀得準**：數字可重現、可對帳，讀錯會被 schema 驗證擋下來。
2. **停了有人知道**：每輪寫心跳，後台能判斷你是不是還活著。
3. **不惹事**：不害帳號被封、不燒爆模型額度、不把秘密散在明文檔裡。

你**不負責**：MacBook 端的播報、大肥魚（dsh-pet）、DSH，也不改後台的線上表。

## 2. 機器與環境

| 項目 | 現況／要求 |
| --- | --- |
| 機器 | Mac mini，常開、接電、有線網路優先 |
| OpenClaw | 尚未安裝。最新為 v2026.12.x；用 stable channel，**鎖版本、關自動更新**（R21） |
| Node | 需 26.1+（或 24.16+）。先 `node -v` 確認 |
| 瀏覽器 | OpenClaw 專用 Chrome profile，跟 pollux 日常瀏覽分開 |
| 這台**不裝** | DSH、dsh-pet |

## 3. 架構（採集端子圖）

```mermaid
flowchart TD
  LA["launchd LaunchAgent"] --> GW["OpenClaw Gateway<br/>127.0.0.1:18789 + token"]
  SCHED["排程<br/>（OpenClaw cron 或 launchd，見 M2）"] --> COL["固定採集腳本"]
  COL --> BR["專用 Chrome profile"]
  BR <--> PLAT[["直播平台"]]
  COL -- schema 驗證失敗 --> AG["OpenClaw agent<br/>例外診斷（限次）"]
  COL --> OB[("outbox<br/>SQLite")]
  COL --> SS[("截圖<br/>本機保留 7 天")]
  OB --> UP["上傳器<br/>重試 + 冪等"]
  UP -- "POST ingest（總覽 §11.2）" --> MCN[("mcn.withflows<br/>tmp_live_*")]
  COL --> HBW["心跳（總覽 §11.3）"] --> MCN
```

## 4. 工作分解與驗收

依序做。每完成一個里程碑，更新本文件 §8「進度給對方看」。

| 里程碑 | 內容 | 驗收標準 |
| --- | --- | --- |
| **M0 機器打底** | 關閉睡眠（`sudo pmset -a sleep 0 disksleep 0`，需 pollux 執行）、停電後自動開機、NTP 校時、FileVault；安裝 Node 與 OpenClaw，`openclaw gateway install` 裝成 LaunchAgent；`openclaw doctor` 通過 | 重開機後 Gateway 自動起來；`openclaw gateway status` 正常 |
| **M1 單房間手動讀取** | 用專用 profile 打開一個直播間，寫出讀「開播狀態、標題、在線人數」的 selector；selector 優先用 `data-*`、aria、文字錨點，不用自動生成的 class | 連續 10 次讀取結果一致；能正確分辨開播和未開播 |
| **M2 排程方式定案** | 查 OpenClaw `/automation/cron-jobs`：排程能否**不經模型**直接跑腳本？能就用 OpenClaw；不能就用 launchd 排日常採集，OpenClaw 只做例外診斷與通知（R4） | 在本文件 §7 寫下結論和依據 |
| **M3 對 mock 接口跑通** | 後台 API 還沒好之前，對總覽 §11.5 的 mock 跑：組快照、算 `snapshot_id`、寫 outbox、上傳、處理重複（409／duplicated） | 斷網 10 分鐘再恢復，資料無遺漏、無重複；同一批重送兩次，後台筆數不變 |
| **M4 驗證與例外** | schema 驗證（必填、數字範圍、和上一筆的變化幅度）；失敗時截圖、存 HTML 片段、叫 agent 診斷（同錯誤每小時最多一次，結果標 `source=agent`）；登入失效或遇驗證碼就停該房間並告警 | 故意改壞 selector，一小時內 agent 只被叫一次，且有告警 |
| **M5 心跳與截圖策略** | 每輪寫心跳（started／finished／skipped／blocked、`outbox_backlog`）；截圖只在狀態變化或失敗時拍，外加每 30 分鐘一張，壓縮成 WebP／JPEG、寬 1280、本機留 7 天 | 跑滿 24 小時：心跳無斷點，截圖目錄小於 1 GB |
| **M6 接真後台** | 換成 mcn.withflows 真 ingest API 與專用寫入 token | MacBook 端能從 query API 看到你的資料（請 pollux 轉告對方確認） |

## 5. 你負責的風險

總覽 §7 的這些風險歸你處理：**R1–R10、R11–R13 的客戶端那一半、R20 的心跳那一半、R21 的 Mac mini 部分**。處理完一條，就在 §8 標註它的編號。

## 6. 紅線（不可以做）

- **不繞過驗證碼或風控**，遇到就停下來、告警、等人處理。
- **不幫任何帳號輸入密碼**。需要登入時，請 pollux 用 OpenClaw 的「Take control」或手動登入。
- **不用 pollux 個人或 MCN 營運主帳號採集**，用專門建立的觀看帳號（Q5）。
- **不寫後台線上表**，ingest token 只能寫 `tmp_live` schema。
- **秘密不寫進 repo 或文件**：token、cookie、API key 只存在 Mac mini 本機（`~/.openclaw` 權限 700，設定檔 600）。
- **不自己改總覽 §11 的契約**，要改先走 §12 的流程。

## 7. 決策紀錄（由你填寫）

| 日期 | 決策 | 依據 |
| --- | --- | --- |
| | M2 排程方式： | |
| | 實際使用的版本組合（OpenClaw／Node／Chrome）： | |

## 8. 進度給對方看（由你填寫）

| 日期 | 完成的里程碑 | 對方需要知道的事（契約影響、資料何時可查） |
| --- | --- | --- |
| | | |

## 9. 需要 pollux 回答的問題

總覽 §9 的 **Q1（平台與條款）、Q2（欄位）、Q4（房間數與頻率）、Q5（採集帳號）、Q7（告警出口）、Q9（截圖是否上傳）**。M1 之前至少要有 Q1、Q2、Q5 的答案。
