# 舊課程包匯入（MCP 與 API）

把一個場館的舊系統課程包送進家教系統，並把對得上的包轉成訂單。給主管的 AI agent 直接操作。

## 用 MCP 連線（建議）

任何支援 MCP、而且能自訂標頭的 agent 都能用。

| 設定 | 值 |
|---|---|
| 傳輸方式 | Streamable HTTP |
| 網址 | `https://<家教系統網域>/api/integrations/legacy-packages/mcp` |
| 標頭 | `Authorization: Bearer <金鑰>` |

多數 agent 的設定檔長這樣，欄位名稱以該 agent 的文件為準：

```json
{
  "mcpServers": {
    "hsinchu-legacy": {
      "type": "http",
      "url": "https://<家教系統網域>/api/integrations/legacy-packages/mcp",
      "headers": { "Authorization": "Bearer <金鑰>" }
    }
  }
}
```

| 工具 | 做什麼 | 對應的 API |
|---|---|---|
| `list_legacy_packages` | 查詢 | `GET /` |
| `import_legacy_packages` | 匯入，預設試跑 | `POST /` |
| `transfer_legacy_packages` | 轉成訂單，預設試跑 | `POST /transfer` |
| `delete_legacy_package` | 刪除，沒有試跑 | `DELETE /:no` |

規則和下面的 API 完全相同，連線時也會自動提供給 agent。agent 不能用 MCP 時，再直接呼叫 API。

> 不要給 agent 系統的 `/mcp` 入口。那是維護用的，可以改程式。

## API 連線

- 網址：`https://<家教系統網域>/api/integrations/legacy-packages`
- 認證：每個請求都帶 `Authorization: Bearer <金鑰>`
- 格式：JSON，請求帶 `Content-Type: application/json`
- 流量：每把金鑰每 5 分鐘 60 次

場館由金鑰決定。請求裡寫的場館會被忽略，也看不到其他場館的包。

## 操作順序

1. `POST /` 試跑，修到沒有 `problems`。
2. 請主管核對筆數與總剩餘堂數。
3. `POST /` 加 `"dry_run": false`，正式寫入。
4. `POST /transfer` 試跑，看哪些會轉、哪些在等。
5. 主管確認後，`POST /transfer` 加 `"dry_run": false`。

> **寫入後就會自動轉。** 每天 01:15（台灣時間）系統會自動把條件符合的包轉成訂單，不會再問一次。還沒核對完，不要做第 3 步。
>
> **等待中的包，會用最後一次匯入的堂數轉。** 匯入後請在舊系統停止扣課。舊系統又有上課時，下一個 01:15 前重送新數字；有退費、過期或爭議時，刪除那一包，交櫃台處理。轉成訂單後，API 不能改也不能刪。

兩個 `POST` 沒給 `dry_run` 就是試跑，只有明確給 `false` 才會寫入。`DELETE` 沒有試跑，呼叫就刪。

## 匯入：`POST /`

一次 1 到 200 筆。任何一筆不合格，整批都不寫。

```json
{
  "dry_run": true,
  "packages": [
    {
      "no": 1234,
      "phone": "0900000000",
      "student_names": ["王小明"],
      "coach": "陳教練",
      "course_name": "家教1VS1",
      "course_type": 1,
      "total_sessions": 6,
      "remaining_sessions": 4,
      "purchase_date": "2026-08-01",
      "uses": [
        { "at": "2026-08-05T19:00:00+08:00", "coach": "陳教練" },
        { "at": "2026-08-12T19:00:00+08:00", "coach": "陳教練" }
      ]
    }
  ]
}
```

| 欄位 | 規則 |
|---|---|
| `no` | 舊單號，1 到 9 位數字。同一包永遠用同一個號碼 |
| `phone` | 家長手機，09 開頭 10 碼。用來對新系統的家長 |
| `student_names` | 學員全名，人數要等於 `course_type` |
| `coach` | 教練全名，和新系統一致 |
| `course_name` | 選填。含 `(20%)` 或 `(50%)` 時，購入係數分別記 1.2、1.5 |
| `course_type` | 1 對幾，例如 1 對 2 填 `2` |
| `total_sessions` | 總堂數，最多 1000，等於 `uses` 筆數加 `remaining_sessions` |
| `remaining_sessions` | 剩餘堂數，至少 1 |
| `purchase_date` | 購買日，`YYYY-MM-DD` |
| `uses` | 已上過的每一堂。`at` 要帶時區；沒上過給 `[]`。`coach` 填實際上課的教練，省略會記成這包的教練 |
| `member_code` | 選填，舊系統的學員編號 |

資料缺漏時不要自己補。把缺的項目列給主管。

**有過期、已退費或有爭議堂數的包，不要匯入，** 也不要為了讓數字相符，去改 `total_sessions` 或 `remaining_sessions`。列給主管，交櫃台處理。

回應：

```json
{ "dry_run": true, "inserted": 1, "updated": 0, "unchanged": 0, "already_transferred": [], "warnings": [] }
```

- 同一批重送不會重複。內容有變就更新，沒變就算 `unchanged`。
- `already_transferred`：自動轉過（含後來取消的），或櫃台已經處理，這次沒有更動。
- `warnings`：有收下，但教練對不到，不會自動轉。請把 `counter_no` 交給櫃台。
- `counter_no`：這包在新系統的 10 位舊單號。**櫃台要輸入這個號碼，不要輸入 `no`**，否則可能對到別的包。
- 不合格時回 400，`problems` 列出第幾筆（`index` 從 0 起算）和原因。

## 轉成訂單：`POST /transfer`

請求：`{ "dry_run": true }`。一次最多 50 包，其餘回 `RUN_LIMIT`。試跑每次看到的都是同一批前 50 包。正式轉完一批後，先試跑下一批給主管看，確認後再正式轉。

```json
{ "dry_run": true, "transferred": [1234], "waiting": [{ "no": 1235, "counter_no": "8000001235", "code": "FAMILY_NOT_MATCHED", "message": "…" }] }
```

全部符合才會轉：

- 家長用同一支手機加入新系統，並綁定 LINE。
- 學員都在這位家長名下，姓名一致。
- 教練是新系統唯一一位同名的在職教練。

轉成的訂單金額是 0，已上過的堂數會補成舊紀錄。不會通知家長。到期日固定是 2027-10-23。

常見等待原因：

| `code` | 怎麼處理 |
|---|---|
| `FAMILY_NOT_MATCHED` | 請家長加入並綁定 LINE，再核對手機和學員姓名。都對還是不轉，請櫃台查 |
| `COACH_NOT_UNIQUE` | 核對教練姓名。仍對不到，就把 `counter_no` 交給櫃台 |
| `ORDER_EXISTS` | 轉過的訂單已取消或退費，不會再自動轉，交給櫃台 |
| `RUN_LIMIT` | 正式轉完這一批後，再處理下一批 |

## 查詢：`GET /`

列出這個場館的包。`state` 是 `waiting`（等待轉入）、`transferred`（已轉成訂單）或 `cancelled`（轉成的訂單已取消或退費，不會再自動轉，交給櫃台）。不回傳家長手機和學員姓名。

## 刪除：`DELETE /:no`

**沒有試跑，呼叫後立刻刪除。先取得主管確認。** 刪掉的包要重新匯入才會回來。

只能刪還沒轉、也沒被櫃台連結過的包，其他回 409，請櫃台在後台處理。

## 錯誤

| 狀態 | 意思 |
|---|---|
| 400 | 資料不合格，照 `problems` 修正 |
| 401 | 金鑰不對 |
| 403 | 這把金鑰沒有匯入權限，或場館目前停用 |
| 409 | 已轉成訂單，或自動轉入目前關閉 |
| 429 | 呼叫太多次，等 5 分鐘 |
| 500 | 處理失敗，用同一批資料重試 |
| 503 | 系統還沒設定金鑰 |

## 金鑰設定（管理者）

在 `INTEGRATION_KEYS` 加一把至少 32 字元的隨機金鑰：

```json
{ "<金鑰>": { "label": "主管 AI 助理", "venue_ids": ["E"], "legacy_import": true } }
```

一把金鑰只能綁一個場館。目前只有 `E` 開放匯入。
要立刻停用，把 `admin_settings` 的 `integration_venue_enabled_E` 設成 `0`，最多 30 秒生效。這個開關也會停掉同場館的現場課表查詢（`/sessions`），但不影響每晚的自動轉入。
這把金鑰也能查同場館的現場課表。
