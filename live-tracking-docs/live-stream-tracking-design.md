# 直播間開播數據追蹤（Live stream data tracking）設計文件

> 版本：草案 v0.1｜日期：2026-12-05｜狀態：臨時驗證版，待 pollux 確認
> 讀者：pollux。這份文件寫給「要不要照這個方向做、先處理哪些坑」的決策用。
> 角色：**總覽 + 唯一的介面契約（§11）**。兩台機器的分工文件：[Mac mini 採集端](live-stream-tracking-macmini.md)、[MacBook 播報端](live-stream-tracking-macbook.md)；合作方式見 §12。

---

## 0. 先講結論

這套東西的骨架沒問題：**Mac mini 採集 → mcn.withflows 臨時表緩衝 → MacBook 查詢播報**，兩台機器不直連，任何一端掛掉都不會拖垮另一端。真正的風險集中在採集端，排前五名的是：

1. **沒人知道採集停了**（P0）。Mac mini 睡眠、斷網、登入過期、頁面改版，任何一個發生，後台只是「不再有新資料」，不會報錯。必須有心跳表 + 「資料過期」告警，而且告警不能只靠大肥魚（MacBook 關機時它也是啞的）。
2. **讓 agent 每輪讀頁面，貴又不穩**（P0）。OpenClaw 的排程是「喚醒 agent」，每次都會跑模型。建議改成：固定腳本按 selector 讀 DOM，agent 只在腳本失敗時出場診斷。
3. **直播平台風控與帳號安全**（P0）。用自動化瀏覽器、固定頻率登入讀頁，最可能的後果是帳號被限流或封禁。不要用 pollux 或公司主帳號，頻率加抖動，遇驗證碼就停下通知人，不嘗試繞過。
4. **上傳不冪等**（P0）。重試、補傳、cron 重疊都會產生重複資料。每筆快照帶確定性的 `snapshot_id`，後台以唯一鍵去重。
5. **臨時表日後會變成「線上資料」**（P1）。臨時版本最常見的結局是被人開始依賴。從第一天就獨立 schema、加 `tmp_` 前綴與到期日，並寫好遷移或下線路徑。

建議處理順序：**先確認平台與欄位（待確認問題 Q1–Q4）→ 心跳與告警 → 固定腳本採集 + 冪等上傳 → 帳號隔離與頻率策略 → 截圖保留政策 → MacBook 播報**。播報放最後，因為它是最不會出事、也最容易補的一段。

---

## 1. 目標與範圍

### 1.1 目標

- 在**不動線上資料鏈路**的前提下，驗證「自動盯直播間 → 把開播數據即時推到 pollux 眼前」這件事值不值得正式做。
- 驗證期要回答的問題：資料採得到嗎？準嗎？多久會斷一次？大肥魚的提醒有沒有用、會不會太吵？

### 1.2 範圍內

| 項目 | 說明 |
| --- | --- |
| 採集 | Mac mini 上定時開直播間頁面，讀開播狀態與核心數字（DOM 文字為主），按較低頻率截圖備查 |
| 上傳 | 寫入 mcn.withflows 後台的**臨時資料表** |
| 查詢與播報 | MacBook 上 DSH + 大肥魚（dsh-pet 0.4.11）定時查後台，冒泡、念出來；對話裡可隨口問 |
| 監控 | 採集心跳、資料過期告警 |

### 1.3 範圍外（刻意不做）

- 和線上資料表的任何 join、外鍵、同步。
- 給 pollux 以外的人看的報表或 dashboard。
- Telegram 推送（之後可在 Mac mini 的 OpenClaw 原生頻道接，見 §8）。
- 兩台 Mac 直連、DSH×OpenClaw 同機共存方案（dsh-openclaw-acp 等），本架構以後台為緩衝，不需要。

---

## 2. 整體架構

```mermaid
flowchart LR
  subgraph MINI["Mac mini（採集端，常開）"]
    LA["launchd<br/>LaunchAgent"] --> GW["OpenClaw Gateway<br/>127.0.0.1:18789 + token"]
    GW --> CRON["排程 Automations"]
    CRON --> COL["固定採集腳本<br/>selector 讀 DOM"]
    COL --> BR["專用 Chrome profile<br/>（openclaw profile）"]
    COL -- 失敗/異常 --> AG["OpenClaw agent<br/>例外診斷"]
    COL --> OB[("本地 outbox<br/>SQLite")]
    COL --> SS[("截圖目錄<br/>保留 N 天")]
    OB --> UP["上傳器<br/>重試 + 冪等鍵"]
  end

  PLAT[["直播平台<br/>（待確認）"]]
  BR <--> PLAT

  subgraph MCN["mcn.withflows 後台"]
    ING["ingest API<br/>寫入專用 token"] --> T[("tmp_live_* 臨時表<br/>獨立 schema")]
    Q["query API<br/>唯讀 token"] --> T
    HB["心跳/過期檢查"] --> T
  end

  UP -- HTTPS --> ING

  subgraph MBP["MacBook（pollux 主力機）"]
    DSH["dsh web<br/>本機服務"] --> PET["dsh-pet 外掛（大肥魚）<br/>/dsh-pet-7340 只聽 127.0.0.1"]
    PET --> SRC["自訂資料來源<br/>仿餘額自訂服務商"]
  end

  SRC -- HTTPS 輪詢 --> Q
  HB -. 告警 .-> ALERT["告警出口<br/>（Email / Telegram，待定）"]
  AG -. 告警 .-> ALERT
```

**設計原則**

1. **後台是唯一的接縫**。Mac mini 只寫、MacBook 只讀，兩邊各持不同權限的 token。
2. **固定腳本做日常、agent 做例外**。正常一輪不碰模型。
3. **先落本地再上傳**。網路斷了資料先存 outbox，恢復後補傳。
4. **告警不依賴 MacBook**。採集停了要有一條不經過大肥魚的通知路徑。

---

## 3. Mac mini 採集流程

```mermaid
flowchart TD
  A["排程觸發（例：每 2 分鐘 ± 隨機 20 秒）"] --> B{"上一輪還在跑？<br/>檔案鎖"}
  B -- 是 --> B1["跳過本輪，記一筆 skipped"] --> Z
  B -- 否 --> C["寫心跳 started"]
  C --> D["打開/重整直播間頁面<br/>專用 profile"]
  D --> E{"登入有效？<br/>無驗證碼？"}
  E -- 否 --> E1["截圖 + 停止該房間採集<br/>告警：需要人工處理"] --> Z
  E -- 是 --> F["按 selector 讀 DOM<br/>開播狀態、在線人數、標題…"]
  F --> G{"schema 驗證通過？<br/>欄位齊、數字合理"}
  G -- 否 --> G1["截圖 + 存 HTML 片段<br/>交 agent 診斷（限次）"] --> G2{"agent 給出可信值？"}
  G2 -- 否 --> E1
  G2 -- 是 --> H
  G -- 是 --> H["組快照 + snapshot_id<br/>寫入本地 outbox"]
  H --> I{"到截圖週期？<br/>或狀態變化？"}
  I -- 是 --> I1["截圖存檔（壓縮）"] --> J
  I -- 否 --> J["上傳器送出未上傳批次"]
  J --> K{"HTTP 2xx 或 409 重複？"}
  K -- 是 --> K1["標記已上傳"] --> L
  K -- 否 --> K2["指數退避，留在 outbox"] --> L
  L["寫心跳 finished + 本輪統計"] --> Z["結束"]
```

要點：

- **固定腳本**可以用 Playwright 掛在 OpenClaw 的專用瀏覽器 profile 上，也可以由 launchd 直接排程（見風險 R4 的說明）。
- **狀態變化觸發截圖**：開播、下播、人數暴漲暴跌時補拍一張，比固定頻率更有用、量也更小。
- **agent 診斷限次**：同一個錯誤 1 小時內最多叫 agent 一次，避免頁面改版時每輪都燒模型。

---

## 4. MacBook 查詢與播報流程

```mermaid
sequenceDiagram
  participant T as dsh-pet 定時器<br/>（eventsRefreshSec）
  participant S as 自訂資料來源
  participant Q as mcn query API
  participant P as 大肥魚（氣泡/語音）
  participant U as pollux

  T->>S: 到點（例：每 5 分鐘）
  S->>Q: GET /tmp/live/summary?since=上次游標
  Q-->>S: 房間清單 + 最新快照 + 採集心跳時間
  alt 採集心跳超過 10 分鐘沒更新
    S->>P: 氣泡「Mac mini 那邊好像停了，最後一筆 14:32」
  else 有值得說的變化（開播/下播/跨閾值）
    S->>P: 氣泡 + 念出來（speak）
  else 沒變化
    S-->>T: 安靜，不冒泡
  end
  U->>P: 在 DSH 對話問「現在誰在播？」
  P->>Q: 同一個 query API
  Q-->>P: 最新快照
  P-->>U: 回答（附資料時間）
```

要點：

- **只在「有變化」時說話**。大肥魚的價值是不打擾的主動提醒，不是每 5 分鐘報一次數。
- **每句播報都帶資料時間**（「14:32 的數字」），避免把過期資料當即時。
- dsh-pet 的餘額功能是「按用量百分比分六檔播動畫」，這個語意不適合直播數據，自訂資料來源只借它的「定時取數 + 氣泡」機制，不借檔位動畫。若要從外部腳本推送，則走 `POST /dsh-pet-7340/broadcast`，該接口需先取占用鎖（`/lock`）。

---

## 5. 資料流與資料表草案

### 5.1 資料流

```
直播頁 DOM ──(selector)──► 快照 JSON ──► Mac mini outbox(SQLite) ──HTTPS──► tmp_live_snapshot
                                                                         ├─► tmp_collector_heartbeat
                                                                         └─► tmp_ingest_batch
MacBook ◄──HTTPS(唯讀)── query API ◄── 以上三表
截圖 ──► Mac mini 本機磁碟（預設不上傳，只上傳檔名與雜湊）
```

### 5.2 資料表（全部放在獨立 schema，例如 `tmp_live`，表名帶 `tmp_` 前綴）

**tmp_live_room**：要盯的直播間（白名單）

| 欄位 | 型別 | 說明 |
| --- | --- | --- |
| room_id | text PK | 平台 + 房間號，例 `douyin:123456` |
| platform | text | 平台代碼 |
| display_name | text | 顯示名稱 |
| enabled | bool | 是否採集 |
| interval_sec | int | 採集間隔 |
| created_at | timestamptz | |

**tmp_live_snapshot**：每次採集一筆

| 欄位 | 型別 | 說明 |
| --- | --- | --- |
| snapshot_id | text PK | `sha256(room_id + captured_at 取整到採集間隔)`，確定性，重送同值 |
| room_id | text | |
| captured_at | timestamptz | **UTC**，Mac mini 本機時間（NTP 同步） |
| received_at | timestamptz | 後台收到時間，由伺服器填 |
| is_live | bool | 是否開播 |
| title | text | 直播標題 |
| viewer_count | int null | 在線人數；讀不到填 null，不填 0 |
| like_count / gift_value | … | 視平台而定（待確認 Q2） |
| raw | jsonb | 原始讀到的文字，供日後校對 |
| source | text | `script` / `agent`（agent 修補的要標出來） |
| collector_version | text | 腳本版本，改版排錯用 |
| screenshot_ref | text null | 截圖檔名 + 雜湊 |

唯一鍵：`snapshot_id`；索引：`(room_id, captured_at desc)`。

**tmp_collector_heartbeat**：採集端每輪寫一筆（或 upsert 最新一筆）

| 欄位 | 型別 | 說明 |
| --- | --- | --- |
| collector_id | text | `mac-mini-01` |
| at | timestamptz | |
| phase | text | started / finished / skipped / blocked |
| ok_rooms / failed_rooms | int | |
| last_error | text null | |
| outbox_backlog | int | 未上傳筆數，網路問題的早期訊號 |

**tmp_ingest_batch**：每次上傳一批，用於冪等與對帳

| 欄位 | 型別 | 說明 |
| --- | --- | --- |
| batch_id | text PK | 客戶端產生的 UUID，作為 `Idempotency-Key` |
| collector_id | text | |
| count | int | |
| accepted / duplicated | int | |
| received_at | timestamptz | |

**資料保留**：快照預設保留 30 天、心跳 7 天，到期自動刪除；整個 schema 設一個「驗證結束日」，到期前決定轉正或下線。

---

## 6. 元件職責

| 元件 | 位置 | 做什麼 | 不做什麼 |
| --- | --- | --- | --- |
| launchd LaunchAgent | Mac mini | 開機自啟 OpenClaw Gateway；崩潰重啟 | 不負責業務邏輯 |
| OpenClaw Gateway | Mac mini | 排程、瀏覽器控制、例外時喚 agent、（之後）Telegram 頻道 | 不在每輪正常採集時跑模型 |
| 固定採集腳本 | Mac mini | 開頁、讀 selector、驗 schema、寫 outbox、截圖 | 不嘗試破解驗證碼或風控 |
| 上傳器 | Mac mini | 批次上傳、重試、冪等 | 不刪 outbox 裡未確認的資料 |
| ingest API | mcn.withflows | 驗 token、去重、寫臨時表 | 不寫任何線上表 |
| query API | mcn.withflows | 唯讀查詢摘要、心跳 | 不提供寫入 |
| 過期檢查 | mcn.withflows | 心跳超時就告警 | — |
| DSH（dsh web） | MacBook | 承載 dsh-pet、提供會話與模型 | 不碰採集 |
| dsh-pet（大肥魚） | MacBook | 定時查、只在有變化時冒泡/念、對話裡回答 | 不是唯一告警出口 |

---

## 7. 設計風險清單

優先級：**P0** = 開始驗證前必做；**P1** = 驗證第一週內處理；**P2** = 轉正前處理。

### A. 採集端（Mac mini）

| # | 風險 | 觸發情境 | 影響 | 緩解方式 | 優先級 |
| --- | --- | --- | --- | --- | --- |
| R1 | Mac mini 睡眠或斷電 | macOS 預設閒置睡眠；停電；系統更新後重開機卡在登入畫面 | 採集整段中斷，後台只是沒有新資料、不報錯 | `sudo pmset -a sleep 0 disksleep 0`、開「停電後自動開機」；開啟自動登入專用帳號（或用 LaunchAgent 前確保使用者已登入）；OpenClaw 以 `openclaw gateway install` 裝成 LaunchAgent；關閉自動安裝系統更新，改手動 | P0 |
| R2 | 斷網或 DNS 異常 | 家用/辦公網路斷線、路由器重開 | 頁面讀不到或上傳失敗 | 本地 outbox 先存、恢復後補傳；心跳帶 `outbox_backlog`，積壓超過閾值即告警 | P0 |
| R3 | 瀏覽器崩潰或記憶體洩漏 | Chrome 長時間開著幾十個直播頁，影片解碼吃滿記憶體 | 讀取卡死、整機變慢，連帶 Gateway 不穩 | 每輪開頁讀完就關，不常駐分頁；能關掉影片就關（靜音、暫停 video 元素）；每天定時重啟瀏覽器；單輪加總超時（例 90 秒）強制結束 | P1 |
| R4 | agent 每輪讀頁：模型成本與結果不穩 | OpenClaw 的排程會「喚醒 agent」，每次都是一次模型呼叫；同一頁面模型可能讀錯欄位、四捨五入、幻覺出數字 | 每月成本隨房間數 × 頻率線性上升（10 房 × 每 2 分鐘 ≈ 每天 7,200 次呼叫）；數字不可重現、無法對帳 | 日常採集用固定 selector 腳本，輸出可驗證；agent 只在 schema 驗證失敗時出場，限次（同錯誤每小時一次），結果標 `source=agent`；若 OpenClaw 排程無法不經模型直接跑腳本，日常採集改由 launchd/cron 直接跑腳本，OpenClaw 只負責例外與通知（需查 `/automation/cron-jobs` 確認） | P0 |
| R5 | 頁面改版導致 DOM 讀取失效 | 平台改 class 名、改版、A/B 測試、不同房間版型不同 | 欄位讀成空或讀錯（例如把點讚數當人數），而且「錯得很安靜」 | selector 優先用語意穩定的屬性（`data-*`、aria label、文字錨點），不用自動生成的 class；schema 驗證（數字範圍、必填欄位、和上一筆的變化幅度）；失敗就截圖 + 存 HTML 片段；`collector_version` 記版本；平台若有官方或開放 API，優先用 API | P0 |
| R6 | 登入過期 | Cookie 過期、平台強制重新登入、異地登入提醒 | 讀到的是未登入頁面，數字缺失或被遮蔽 | 每輪先檢查「已登入」標記；失效就停該平台採集並告警，**不自動輸入密碼**；由人用 OpenClaw 的「Take control」或手動登入一次；記錄每次登入失效時間，估算續期週期 | P0 |
| R7 | 直播平台風控、反爬、帳號安全 | 固定頻率、同一 IP、自動化瀏覽器指紋、高頻重整 | 帳號被限流、要求驗證、封禁；若用的是主播或公司主帳號，損失遠大於這個驗證專案 | 用**專門建立的低權限觀看帳號**，不用 pollux 個人或 MCN 營運帳號；能不登入就不登入；頻率按需要定（開播狀態每 2–5 分鐘足夠），加隨機抖動；遇驗證碼立即停止並通知人，**不嘗試繞過**；先讀平台服務條款，確認自動化讀取是否被禁止（待確認 Q1） | P0 |
| R8 | 截圖存量與隱私 | 每房每分鐘一張 PNG；畫面含觀眾暱稱、彈幕、頭像 | 磁碟幾週內塞滿（1 張 ≈ 300 KB，10 房 × 每分鐘 ≈ 每天 4 GB）；截圖含第三方個資，若上傳或外流有合規問題 | 預設只在「狀態變化或讀取失敗」時截圖，另加每 30 分鐘一張；轉 WebP/JPEG 壓縮、縮到 1280 寬；本機保留 7 天自動刪；預設**不上傳截圖**，只上傳檔名與雜湊；必要時對彈幕區打碼；截圖目錄權限 700 | P1 |
| R9 | 排程重疊與時間漂移 | 某輪跑超過間隔、機器喚醒後補跑多輪 | 同一房間同時兩個分頁、重複資料、資源暴增 | 檔案鎖防重入；錯過的輪次直接跳過不補；單輪超時上限 | P1 |
| R10 | OpenClaw 憑據與 API key 保存 | 模型 API key、mcn ingest token、平台帳號 cookie 都在 Mac mini 上；OpenClaw 文件提到 `~/.openclaw/openclaw.json` 可能含 token、transcript 與 log 可能以明文含秘密 | Mac mini 被他人碰到或備份外流，所有憑據一起洩漏 | `~/.openclaw` 權限 700、`openclaw.json` 600；跑 `openclaw security audit`；mcn token 只給 ingest 寫入權限、限 IP（若後台支援）、可隨時撤銷；模型 key 設月度上限；Mac mini 開 FileVault；不要把 `~/.openclaw` 放進 iCloud/Time Machine 以外的同步盤；Gateway 維持 loopback + token，不對外 | P0 |

### B. 傳輸與後台（mcn.withflows）

| # | 風險 | 觸發情境 | 影響 | 緩解方式 | 優先級 |
| --- | --- | --- | --- | --- | --- |
| R11 | 上傳鑑權 | 後台還沒有 API（待確認 Q3），臨時用帳密登入後台模擬表單，或共用一個萬用 token | 帳密存在 Mac mini 上、權限過大；表單改版就壞 | 請後台開一支專用 ingest API + 專用 token（只寫 `tmp_live` schema）；寫入與查詢分兩個 token；token 有效期與撤銷方式寫清楚 | P0 |
| R12 | 重試、冪等、去重 | 上傳逾時但其實已寫入；斷網後批次補傳；腳本重跑 | 重複快照，統計灌水 | 確定性 `snapshot_id` 作唯一鍵，後台 `ON CONFLICT DO NOTHING`；批次帶 `Idempotency-Key`；重複回 409 或 200 + duplicated 計數，客戶端都視為成功；指數退避 + 上限，超過上限留在 outbox 等下一輪 | P0 |
| R13 | 時鐘與時區 | Mac mini 時鐘漂移；後台用伺服器時間；顯示時混用 UTC 與台北時間 | 「幾點開播」對不上，跨日統計錯一天 | 一律存 UTC（`timestamptz`），同時存 `captured_at`（採集端）與 `received_at`（後台）；兩者差超過 2 分鐘就記警告；只在顯示層轉當地時區（待確認 Q6）；Mac mini 開 NTP 自動校時 | P1 |
| R14 | 臨時表與線上資料的隔離 | 後來有人為了方便直接 join 線上主播表；或臨時表建在線上同一個 schema | 臨時資料滲入正式報表；臨時表的寫入壓力或錯誤影響線上 | 獨立 schema（或獨立資料庫）、`tmp_` 前綴、表註解寫明「驗證用、到期日」；ingest token 無權碰其他 schema；不建任何指向線上表的外鍵；房間用平台原生 ID，不用線上主播 ID | P1 |
| R15 | 之後的遷移路徑不清 | 驗證成功後想轉正，發現欄位命名、時區、ID 和線上不一致；或驗證失敗但表一直沒刪 | 轉正要重做；或殭屍表長期存在 | 現在就定下「驗證結束日」；轉正時：以 `raw` 欄位重新解析、用對照表把平台房間 ID 映射到線上主播 ID、一次性回填；不轉正則整個 schema drop；遷移腳本與下線腳本都放 repo | P2 |

### C. 查詢與播報端（MacBook）

| # | 風險 | 觸發情境 | 影響 | 緩解方式 | 優先級 |
| --- | --- | --- | --- | --- | --- |
| R16 | MacBook 關機時的播報缺口 | 下班闔上蓋子、關掉 `dsh web`、出差 | 這段時間的開播事件沒人知道；採集端不受影響，但「提醒」價值歸零 | 接受這個缺口，但明確定義：大肥魚是「在電腦前時的提醒」，不是告警系統；重開後做一次「錯過摘要」（自上次查詢游標以來的開播/下播）；真正要即時的事件走 Mac mini 端 Telegram（見 §8） | P1 |
| R17 | dsh-pet HTTP 接口只聽 127.0.0.1 且無鑑權 | 本機任何程序（瀏覽器擴充、npm 腳本、惡意套件）都能呼叫 `/dsh-pet-7340/*`；有人為了手機看而把埠轉發出去 | 偽造播報（例如假裝「某主播下播了」）、讀走對話記憶、改設定；轉發到外網則等於公開 | 絕不做埠轉發或反向代理；把「播報內容」當提示，不當事實（重要決策回後台看）；mcn query token 存在 dsh-pet 自訂來源設定裡時，用唯讀 token，洩漏損失有限；DSH 的設定檔權限 600 | P1 |
| R18 | 播報太吵或資料過期仍播報 | 每 5 分鐘報一次人數；後台查得到但資料是一小時前的 | pollux 開始關靜音，提醒失效；或依據舊資料做判斷 | 只在變化時說（開播/下播/跨閾值）；同一房間同一事件冷卻 30 分鐘；每句帶資料時間；超過 10 分鐘的資料改說「採集停了」而不是報數 | P1 |
| R19 | 借用餘額機制的語意不合 | 用「自訂服務商」接資料，餘額的六檔動畫是按「用了百分之幾」推 | 開播數據觸發「分文不剩」之類動畫，意思錯亂 | 自訂資料來源只用取數與氣泡；動畫用 `/anim` 點播或關閉該寵物的餘額動畫；或改走外部腳本 + `/lock` + `/broadcast` | P2 |

### D. 全局

| # | 風險 | 觸發情境 | 影響 | 緩解方式 | 優先級 |
| --- | --- | --- | --- | --- | --- |
| R20 | 監控與告警缺位：誰發現採集停了 | 以上任何採集端故障 | 停了好幾天才發現，驗證期資料出現大洞，結論不可信 | 後台跑過期檢查：任一啟用房間在開播時段超過 10 分鐘無快照、或心跳超過 10 分鐘未更新 → 告警；告警出口**不經 MacBook**（Email 或 Telegram）；每天固定一則「昨日採集健康度」摘要（成功率、斷線時段、agent 介入次數）；OpenClaw hook 可用 `cron_changed`、`gateway_stop` 等事件做輔助通知 | P0 |
| R21 | DSH 與 OpenClaw 版本快速迭代 | DSH 是 `0.2.2-rc.5` 預覽版；OpenClaw 月更（例：`v2026.7.2-beta.4` 才移除 hot/restart 重載模式）；Node 版本要求跟著變 | 一次升級讓外掛 API、排程設定、瀏覽器整合壞掉，而且常在沒人注意時（自動更新） | 鎖版本：npm 固定精確版號、OpenClaw 用 stable channel 並關自動更新；升級前看 changelog、先在 MacBook 試；記錄目前可用的版本組合（OpenClaw / Node / Chrome / DSH / dsh-pet）；採集腳本不依賴 OpenClaw 內部 API，只依賴瀏覽器，降低耦合 | P1 |
| R22 | 一人維運 | 只有 pollux 懂這套東西 | pollux 休假時壞了沒人修 | 這份文件 + 一頁 runbook（怎麼重啟、怎麼重新登入、怎麼看心跳）；驗證期本來就可以接受停擺，但要有人知道「停了」 | P2 |

---

## 8. 之後可以加的東西（不在這次範圍）

- **Telegram**：在 Mac mini 的 OpenClaw 原生 Telegram 頻道，DM 策略設為 allowlist，只允許 pollux；採集端告警與重大開播事件直接推手機，補 MacBook 關機的缺口。
- **多台採集**：第二台機器做備援時，`snapshot_id` 的確定性設計已能自動去重。
- **改用官方 API**：若平台有開放 API，採集端整段可以換掉，後台與 MacBook 不受影響。

---

## 9. 待 pollux 確認的問題

| # | 問題 | 為什麼重要 |
| --- | --- | --- |
| Q1 | 盯的是哪個（些）直播平台？服務條款是否允許自動化讀取？ | 決定風控強度、是否需要登入、selector 怎麼寫 |
| Q2 | 要哪些欄位？（開播狀態、標題、在線人數、點讚、禮物、商品…） | 決定表結構與讀取難度；有些欄位只有主播後台看得到 |
| Q3 | mcn.withflows 後台現在有沒有可寫入的 API？誰能開 token 與 schema？ | 沒有 API 就得先做，否則採集端只能模擬登入表單（R11） |
| Q4 | 要盯幾個直播間？頻率多少才夠？ | 決定成本、風控壓力、截圖量 |
| Q5 | 採集用哪個帳號？能否開一個專用觀看帳號？ | R7 帳號安全 |
| Q6 | 時間顯示用哪個時區？（預設 Asia/Taipei） | R13 |
| Q7 | 採集停了，希望用什麼方式被通知？（Email / Telegram / 其他） | R20 告警出口 |
| Q8 | 驗證期多長？到期怎麼判斷成功？ | R15 遷移與下線 |
| Q9 | 截圖是否需要上傳後台？是否涉及觀眾個資需要打碼？ | R8 |

---

## 10. 參考來源

- OpenClaw Gateway（LaunchAgent、預設 loopback:18789、token 鑑權）：https://docs.openclaw.ai/gateway
- OpenClaw 排程 Automations（排程會喚醒 agent）：https://docs.openclaw.ai/automation
- OpenClaw 瀏覽器工具（專用 profile、截圖、Take control 處理登入）：https://docs.openclaw.ai/tools/browser
- OpenClaw 外掛 hooks（`cron_changed`、`gateway_stop`、`after_tool_call` 等）：https://docs.openclaw.ai/plugins/hooks/reference
- OpenClaw 憑據存放與安全建議（`~/.openclaw` 權限、`openclaw security audit`）：https://docs.openclaw.ai/gateway/security/secrets-and-storage
- OpenClaw Telegram 頻道（DM 預設 pairing、可設 allowlist）：https://docs.openclaw.ai/channels/telegram
- OpenClaw 安裝需求（Node 24.16+ 或 26.1+）：https://docs.openclaw.ai/install
- dsh-pet 對外接口（`/dsh-pet-7340`、只聽 127.0.0.1、無鑑權、`/lock`、`/broadcast`）：`dsh-pet/API.md`、`dsh-pet/openapi.yaml`
- dsh-pet 餘額與自訂服務商、刷新週期 `eventsRefreshSec.balance`：`dsh-pet/FEATURES.md`、`dsh-pet/CONFIG.md`

尚未查證：OpenClaw 排程能否不經模型直接執行腳本（`/automation/cron-jobs`）、Telegram `dmPolicy` 各選項的精確定義（`/channels/telegram/access-control`）。

---

## 11. 介面契約（兩端共用，唯一來源）

> 契約版本：**v0.1 草案**（2026-12-05）。後台 API 還不存在（Q3），以下路徑與欄位是兩端先對齊用的提案；後台實作時若要改，照 §12.3 的流程更新版本號。
> 兩份分工文件都**引用這一節，不另外抄寫**。

### 11.1 共通規則

- 傳輸：HTTPS + JSON（UTF-8）。鑑權：`Authorization: Bearer <token>`。寫入和查詢用**兩個不同的 token**。
- 時間：一律 ISO 8601 的 **UTC**（例 `2026-12-05T03:10:00Z`），只在顯示時轉當地時區。
- 讀不到的數字填 `null`，不要填 `0`。
- 未知欄位：接收方必須忽略，不可報錯（方便日後加欄位）。

### 11.2 寫入：`POST /api/tmp/live/ingest`（Mac mini → 後台，寫入 token）

```json
{
  "contract_version": "0.1",
  "batch_id": "6f1c0c4e-…",
  "collector_id": "mac-mini-01",
  "snapshots": [
    {
      "snapshot_id": "sha256(room_id + captured_at 取整到採集間隔)",
      "room_id": "douyin:123456",
      "captured_at": "2026-12-05T03:10:00Z",
      "is_live": true,
      "title": "…",
      "viewer_count": 1234,
      "metrics": { "like_count": 5678 },
      "raw": { "viewer_text": "1234 在線" },
      "source": "script",
      "collector_version": "0.1.0",
      "screenshot_ref": null
    }
  ],
  "heartbeat": {
    "at": "2026-12-05T03:10:05Z",
    "phase": "finished",
    "ok_rooms": 9,
    "failed_rooms": 1,
    "last_error": "douyin:888 login-expired",
    "outbox_backlog": 0
  }
}
```

- 請求標頭另帶 `Idempotency-Key: <batch_id>`。
- 回應 `200 {"accepted": n, "duplicated": m}`。整批重送回 `409` 或 `200` 加上 `duplicated` 計數，**客戶端兩種都當成功**。
- `metrics` 放各平台特有的欄位（等 Q2 確認），通用欄位不放進去。

### 11.3 心跳

心跳跟著每次 ingest 一起送（`heartbeat` 欄位）。如果某一輪沒有快照，也要送一個只有 `heartbeat`、`snapshots: []` 的請求。後台超過 10 分鐘沒收到心跳就告警（R20）。

### 11.4 查詢：`GET /api/tmp/live/summary`（MacBook → 後台，唯讀 token）

```json
{
  "contract_version": "0.1",
  "generated_at": "2026-12-05T03:12:00Z",
  "collector": {
    "collector_id": "mac-mini-01",
    "last_heartbeat_at": "2026-12-05T03:10:05Z",
    "phase": "finished",
    "outbox_backlog": 0,
    "last_error": null
  },
  "rooms": [
    {
      "room_id": "douyin:123456",
      "display_name": "…",
      "enabled": true,
      "latest": { "captured_at": "2026-12-05T03:10:00Z", "is_live": true, "title": "…", "viewer_count": 1234, "metrics": {} }
    }
  ]
}
```

- 「開播、下播、跨門檻」這些事件**由 MacBook 端自己比對前後兩次摘要產生**，後台只提供最新狀態，以減少後台的工作量。
- 選用：`GET /api/tmp/live/rooms/{room_id}/snapshots?from=&to=`，給對話裡「今天走勢如何」這類問題使用。

### 11.5 mock 與範例資料

兩端在後台 API 完成前各自對 mock 開發：Mac mini 端 mock ingest（驗證冪等），MacBook 端 mock summary（驗證事件判斷）。範例 JSON 以本節為準；需要新的情境就新增範例，不要改既有欄位的意思。

---

## 12. 分工與合作

### 12.1 誰做什麼

| 範圍 | 負責 | 工作說明 |
| --- | --- | --- |
| Mac mini：採集、上傳、心跳、截圖 | 採集端 Claude（Mac mini） | [`live-stream-tracking-macmini.md`](live-stream-tracking-macmini.md) |
| MacBook：查詢、事件判斷、大肥魚播報、對話查詢 | 播報端 Claude（MacBook） | [`live-stream-tracking-macbook.md`](live-stream-tracking-macbook.md) |
| mcn.withflows 後台 ingest／query API、過期告警 | **待定**（Q3：誰來開 API 和 token） | 本文件 §5、§11 |
| 本文件（總覽與契約） | pollux 拍板，兩端 Claude 都可以提修改 | — |

### 12.2 兩台機器怎麼同步

兩台 Mac 不直接連線，兩個 Claude 也看不到對方的對話。同步靠**同一份文件**加上 **pollux 轉達**：

1. 建議把 `docs/` 這三份文件放進同一個 git repo（例如 mcn.withflows 的 repo 或一個新的私有 repo），兩台機器各自 pull。在那之前，由 pollux 手動複製。
2. 每個 Claude 只改**自己的分工文件**，以及總覽 §11 的契約（必須照 12.3 的流程）。
3. 每完成一個里程碑，就更新自己分工文件 §8「進度給對方看」，pollux 把這一段轉給另一台。

### 12.3 改契約的流程

1. 提議方在總覽 §11 修改，`contract_version` 加 0.1，並在下面的變更紀錄寫一行。
2. 請 pollux 把變更轉給另一台的 Claude 確認。
3. 對方確認之前，兩端都繼續照舊版本跑。新增欄位屬於相容變更，接收方本來就會忽略未知欄位，可以先上線。

| 契約版本 | 日期 | 變更 | 提議方 | 對方確認 |
| --- | --- | --- | --- | --- |
| 0.1 | 2026-12-05 | 初版草案 | 總覽 | — |
