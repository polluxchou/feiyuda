# 直播數據追蹤：MacBook 查詢與播報端工作說明

> 版本：v0.1｜日期：2026-12-05｜給：MacBook 上的 Claude（以下稱「播報端 Claude」）
> 總覽與唯一的介面契約：[`live-stream-tracking-design.md`](live-stream-tracking-design.md)（下稱「總覽」）
> 對方：Mac mini 上的 Claude，工作說明在 [`live-stream-tracking-macmini.md`](live-stream-tracking-macmini.md)

開工前先讀完總覽的 §0、§4、§5、§7，以及 §11「介面契約」、§12「分工與合作」。這份文件只寫播報端要做的事，**不重複定義契約**；兩份文件說法不同時，以總覽 §11 為準。

---

## 1. 你的角色

你負責「pollux 坐在電腦前時，大肥魚能及時、安靜、正確地告訴他直播間發生了什麼」。成功的標準：

1. **只在有變化時說話**：開播、下播、跨過門檻、採集停了。沒有變化就不出聲。
2. **每句都帶資料時間**：絕不把過期的資料當成即時資料播出去。
3. **隨口問得到**：在 DSH 對話裡問「現在誰在播」，能拿到正確答案。

你**不負責**：採集、瀏覽器、OpenClaw、後台寫入。這台**不裝 OpenClaw**。

## 2. 機器與環境（2026-12-05 的現況）

| 項目 | 現況 |
| --- | --- |
| DSH | 官方 `@deepseek-ai/dsh@0.2.2-rc.5`，用 `dsh web` 啟動（本機服務 + 瀏覽器介面，目前在 3080 埠）。DeepSeek API key 已由 pollux 填好 |
| 大肥魚 | dsh-pet 本機修改版，以 `file:/Users/fengzhou/Code/Demo/feiyuda/dsh-pet/dsh-pet` 裝進 `~/.dsh/profiles/web`。包含頭頂的半圈快捷按鈕（`radial.js`） |
| dsh-pet 原始碼 | `/Users/fengzhou/Code/Demo/feiyuda/dsh-pet`，分支 `pollux/local-mac`，**有 20 個修改加 5 個新檔案尚未 commit**（不是這個專案寫的） |
| 改了 dsh-pet 之後 | `npm run build`，再重啟 `dsh web` 才會生效 |

**重要**：不要動 dsh-pet 裡那批尚未 commit 的修改。播報功能**寫成獨立的 DSH 外掛**，透過 dsh-pet 對外開放的接口來驅動它（見 M1），不要直接改 dsh-pet 的原始碼。

## 3. 架構（播報端子圖）

```mermaid
flowchart TD
  Q[("mcn.withflows<br/>query API（總覽 §11.4）")]
  subgraph DSH["dsh web（本機服務）"]
    LT["新外掛 dsh-live-tracker<br/>（你要寫的）"]
    PET["dsh-pet 外掛（大肥魚）"]
    ST[("本機狀態檔<br/>上次看到的狀態、冷卻時間")]
  end
  LT -- "定時 GET（唯讀 token）" --> Q
  LT <--> ST
  LT -- "petApi7340.balance.register<br/>（取數 + 氣泡）" --> PET
  LT -- "變化時：/lock → /broadcast（念出來）" --> PET
  U["pollux"] -- "DSH 對話：現在誰在播？" --> DSH
```

## 4. 工作分解與驗收

| 里程碑 | 內容 | 驗收標準 |
| --- | --- | --- |
| **M0 mock 查詢接口** | 照總覽 §11.4 與 §11.5，寫一個本機 mock query server 和幾份範例資料：有人開播、有人下播、心跳過期 | 用 `curl` 能拿到三種情境的回應 |
| **M1 外掛骨架** | 新建一個 DSH 外掛（暫名 `dsh-live-tracker`，放在 `/Users/fengzhou/Code/Demo/feiyuda/` 底下的新資料夾），用 `ctx.get('petApi7340').balance.register({ id, fetch, shape: 'custom' })` 註冊資料來源（參考 dsh-pet 的 `CORDIS.md` §balance.register 與 `tools/cordis-probe` 範例） | `balance.list()` 列得出你的 id；右鍵「查看餘額」能看到直播摘要氣泡 |
| **M2 只在有變化時說話** | 拿這次的摘要和本機狀態檔比對，產生事件：開播、下播、跨門檻、心跳超過 10 分鐘；同一房間同一事件冷卻 30 分鐘；需要念出來的事件走 `/lock` → `/broadcast`（`speak: true`）→ 釋放鎖 | 用 mock 切換情境：每種事件只說一次；沒變化時完全不出聲 |
| **M3 錯過摘要** | `dsh web` 啟動時，總結「上次查詢之後發生了什麼」，說一次就好 | 關掉一小時再開，大肥魚說一句摘要，不會連發 |
| **M4 對話裡能問** | 讓 DSH 對話可以查直播狀態（先查 DSH 有什麼方式讓 agent 呼叫外部 API：工具、MCP 或指令），回答時附上資料時間 | 問「現在誰在播」，答案和 mock 一致，並寫出「XX:XX 的資料」 |
| **M5 接真後台** | 換成 mcn.withflows 真 query API 與唯讀 token | 能看到 Mac mini 上傳的真實資料（請 pollux 轉告對方） |

## 5. 你負責的風險

總覽 §7 的這些風險歸你處理：**R16–R19、R13 的顯示時區、R17 的接口安全、R21 的 MacBook 部分**。

特別注意 **R19**：餘額機制的六檔動畫是「用了百分之幾」的意思，套在直播數據上會語意錯亂。註冊時用 `shape: 'custom'`，並確認不會觸發餘額的檔位動畫；如果還是會觸發，就把這隻寵物的餘額動畫關掉，或只用 `/broadcast`。

## 6. 紅線（不可以做）

- **不改 dsh-pet 尚未 commit 的修改**，也不幫它 commit；需要 dsh-pet 新增能力時，先寫進 §8 告訴 pollux。
- **不把 `/dsh-pet-7340` 轉發到外網**，也不加反向代理（R17）。
- **只用唯讀 query token**，token 存在本機設定檔（權限 600），不寫進 repo 或文件。
- **大肥魚不是告警系統**：採集停了的正式告警由後台負責（R20），你只做「在電腦前時」的提醒。
- **不自己改總覽 §11 的契約**，要改先走 §12 的流程。

## 7. 決策紀錄（由你填寫）

| 日期 | 決策 | 依據 |
| --- | --- | --- |
| | M4 對話查詢的接法： | |
| | 外掛名稱與存放位置： | |

## 8. 進度給對方看（由你填寫）

| 日期 | 完成的里程碑 | 對方需要知道的事（契約影響、需要對方配合的地方） |
| --- | --- | --- |
| | | |

## 9. 需要 pollux 回答的問題

總覽 §9 的 **Q6（顯示時區）**，以及：

- 哪些變化值得說？門檻怎麼定？（例如在線人數超過多少、漲跌幅多少）
- 哪些事件要念出來，哪些只冒泡就好？
