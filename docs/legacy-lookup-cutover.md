# 舊家教系統反查：切換步驟

本頁是主人執行的操作；合併、正式匯入與 Publish 由主人決定。匯出檔含個資，保留在受保護的本機路徑，不放 Git、公開 repo、Replit 工作目錄或截圖。

1. 確認此 PR 已合併。先讓櫃台停止在舊站勾選或修改，再由主人重新匯出並保留完整檔案，避免匯出後的新操作遺漏。
2. 在 [Neon Console](https://neon.com/docs/manage/databases) 選家教系統的專案和正確的正式 branch，進入 **Postgres database → Databases → Add database**，新建另一個 database（例如 `legacy_lookup`）並選擇 owner。確認新連線字串指向新 database，不是主庫。使用有權在新庫建立資料表的帳號。
3. 在 Replit 的 [Secrets](https://docs.replit.com/core-concepts/project-editor/app-setup/secrets) 新增 `LEGACY_LOOKUP_DATABASE_URL`，值為新庫的連線字串；在 **Publishing → Adjust settings → Production app secrets** 也確認正式環境有同名設定。不要把值貼到聊天或文件。
4. 合併後，在家教 Replit Shell 依既有流程執行 `node scripts/github-sync.js sync`，確認拉到合併版本且工作目錄乾淨。不要在 Replit 專案目錄上傳匯出檔。
5. 在有 Node.js、此版本程式及 server 依賴的受信任 Windows 本機 PowerShell 7，切到此版本 Tutor-System 根目錄，依提示輸入新庫的連線字串，將範例路徑換成真正的本機匯出檔路徑：

   ```powershell
   $env:LEGACY_LOOKUP_DATABASE_URL = Read-Host '貼上新建的舊資料庫連線字串' -MaskInput
   $exportPath = 'D:\私密路徑\legacy-course-desk-export.json'
   node server/legacy-lookup/import.js plan $exportPath
   ```

   先看 plan 印出的 database 名稱及 host，確認是新開的那個資料庫，再執行：

   ```powershell
   node server/legacy-lookup/import.js apply $exportPath
   # 若另有獨立的教練回報結案匯出檔，可一併合併（冪等，不會重複建包或清掉既有櫃台核對）：
   # node server/legacy-lookup/import.js apply $exportPath --settlement 'D:\私密路徑\coach-settlement.json'
   # 或僅單獨更新結案課程包（不動其他活躍包）：
   # node server/legacy-lookup/import.js apply-settlement 'D:\私密路徑\coach-settlement.json'
   ```

   apply 成功後執行獨立核對，並清除本次 PowerShell 行程裡的連線變數：

   ```powershell
   node server/legacy-lookup/verify.js $exportPath
   Remove-Item Env:\LEGACY_LOOKUP_DATABASE_URL
   ```

   verify 應為 `PASS`。重跑不新增重複包／紀錄，並保留比來源更新的櫃台核對。若報錯或數字不同先停，保留去識別結果，不要改主庫或清空重來。
6. 在 Replit 確認正式 Secrets 後按 Publish。登入正式後台「舊家教系統反查」，先以管理員及櫃台帳號核對各自可查的館別、5 欄位搜尋、教練搜尋選單、燈號即時筆數、轉入狀態（含「不轉（教練回報結案）」8 包標紅、剩餘強制 0、不入已轉入區）、新系統核對、分區、同發票群組與 10 項一致性核對視窗、明細與 41 原始欄位、三個輔助視窗，以及櫃台已核對勾選與編輯留痕。比對與舊站有兩處刻意不同：發票去掉分隔符號後再比；多包搶同一張待確認候選發票時判為「待確認」。12/02 匯出基準為 768 包、4,608 筆逐堂、4,608／1,528／3,061 堂、綠／黃／紅 269／454／45（含教練回報結案 8 包／48 筆逐堂／已用 29／剩餘強制 0）；同發票 630 組（有效格式 402 組、共用 73 組：一致 56／衝突 8／資料不足 9）。原館別空白時依舊館別歸屬後，三民高中 231、三重商工 192、新北高中 312、僅管理員可見 33。舊摘要 4,614 筆含已刪包的 6 筆，與匯出 4,608 差異已對照原表。
7. 新頁與匯出核對完成後，在 Replit 正式設定中移除或清空 `YZ_WEBHOOK_URL`，保留 `YZ_WEBHOOK_SECRET` 以利必要時恢復；依 Replit 提示套用正式設定並確認不再推送。程式 `server/services/yazhengSync.js` 的 `webhookConfig` 在 URL 未設定時停用推送。不要提前關閉舊站仍需使用的同步。
8. 確認新系統在正式站能完整使用、櫃台已接手、舊資料與勾選皆核對無誤後，最後才由主人移除 GPT 網站。

原版教學手冊 PDF 含敏感資料疑慮，未納入公開 repo；頁面內建去識別 8 頁投影片檢視器，如需於私密伺服器提供原版 PDF 下載，可設定環境變數 `LEGACY_LOOKUP_MANUAL_PDF_PATH` 指向伺服器本機私密 PDF 路徑（仍受後台登入與權限保護）。正式環境與部署結果均須現場實查。
