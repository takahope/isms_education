# 企業資訊安全教育訓練系統 (ISMS Education System)

此專案是一個基於 Google Apps Script (GAS) 開發的輕量化教育訓練平台，旨在提供企業內部的資訊安全宣導、影片觀看與課後測驗。

## 專案概述

*   **目的**：確保員工完成必要的資安教育訓練，並紀錄其學習進度與測驗成績。
*   **架構**：
    *   **前端 (Frontend)**：單頁應用程式 (SPA)，使用 Tailwind CSS 進行排版，並整合 YouTube API 進行影片播放控制。
    *   **後端 (Backend)**：Google Apps Script，負責提供網頁進入點與處理資料存取（Google Sheets）。

## 目錄結構

*   `code.js`：根目錄的 GAS 後端；處理 `doGet`、資料存取與寄信工作流程。
*   `index.html`：根目錄的小寫主頁 HTML；包含影片與測驗介面。
*   `stats.html`：根目錄的即時課程統計儀表板 HTML（`?page=stats`）。
*   `mention.html`：根目錄的催辦、報表與教育訓練匯入 HTML（`?page=mention`）。
*   `course-admin.html`：根目錄的課程管理 HTML（`?page=course-admin`）。
*   `Admin_Nav_Fab.html`：根目錄共用的管理員快速切換 FAB 局部 HTML（透過 `include('Admin_Nav_Fab')` 掛載於四個頁面）。
*   `env.js`：環境設定，包含 `ENV.MASTER_SHEET_ID`。
*   `appsscript.json`：GAS manifest 與 OAuth 範圍。
*   `example/`：參考與舊版材料，不是部署目標。

## 核心功能說明

### 1. 影片觀看控制 (防呆與防弊)
*   **禁止快轉**：系統每秒檢查觀看進度，若偵測到跳轉超過 3 秒，會強制暫停並跳回原處。
*   **閒置偵測**：每 5 分鐘彈出視窗確認使用者是否在座位上，逾時未確認將自動暫停。
*   **焦點監控**：當使用者切換分頁或縮小瀏覽器時，影片會自動暫停，確保學習品質（可於通知管理頁面頁首開關彈性切換「允許背景播放」或透過網址參數 `?bg=1` 放寬）。
*   **進度保存**：使用 `localStorage` 紀錄觀看時間，即使重新整理頁面也能接續觀看。

### 2. 課後測驗與紀錄
*   **自動評分**：前端即時計算測驗分數，達到及格門檻（預設 70 分）才算通過。
*   **資料同步**：透過 `google.script.run` 調用後端函數，將「姓名、員工編號、觀看影片、測驗分數、結果」寫入 Google 試算表。

## 部署說明

此專案設計為部署於 **Google Apps Script**：

請以根目錄的部署檔案為準；`example/` 僅供參考，不是部署目標。

1. 建立或開啟綁定 Google 試算表的 Apps Script 專案。
2. 將根目錄的 `code.js`、`env.js` 與 `appsscript.json` 同步至 Apps Script 專案；`appsscript.json` 的 OAuth 範圍必須一併保留。
3. 將根目錄的 `index.html`、`stats.html`、`mention.html`、`course-admin.html`、`Website_Tour_Guide.html` 與 `Admin_Nav_Fab.html` 同步為 Apps Script 的 HTML 檔案。`doGet()` 會載入小寫的 `index`，因此不得改成 `Index.html`；缺少 `Admin_Nav_Fab.html` 會導致 `include('Admin_Nav_Fab')` 載入失敗。
4. 在 `env.js` 設定 `ENV.MASTER_SHEET_ID`，使其指向可連線的 Google 試算表；該試算表必須包含 `人員主檔`，且 A 欄為 Email、B 欄為顯示名稱。
5. 點擊「部署」>「新部署」，選擇「網頁應用程式」，設定執行身分與存取權限，並完成要求的 OAuth 授權。

### 教育訓練匯入信件設定

教育訓練匯入功能會從 Drive 的 XLSX 範本建立單一附件，並以一封信寄給固定收件人。部署管理員應依序完成下列設定：

1. 將 `importtemplate_v20251226 (1).xlsx` 上傳到 Google Drive；請保持為 XLSX，**不需要轉換成 Google Sheet**。
2. 複製該 Drive 檔案 ID，於 Apps Script「專案設定」>「指令碼屬性」設定 `TRAINING_IMPORT_TEMPLATE_FILE_ID`。
3. 在同一處設定 `TRAINING_IMPORT_RECIPIENT_EMAIL` 為固定收件者的 Email。
4. 設定 `DASHBOARD_ALLOWED_EMAILS` 為所有獲准操作催辦與教育訓練匯入功能的帳號（多個 Email 以逗號或換行分隔）。
5. 確認固定收件者，以及 `DASHBOARD_ALLOWED_EMAILS` 中的**每一位操作者**，都能在 `人員主檔` A:B 欄解析到中文姓名（A 欄 Email、B 欄中文姓名）；不可只設定部署帳號。
6. 將範本檔案以 Viewer 權限分享給 Web App 的執行帳號。
7. 在 Apps Script 編輯器上方的函式選單選擇 `authorizeDriveAppScope` 並手動執行一次；依畫面選擇 Web App 的部署帳號並核准 Drive 唯讀權限。執行成功時，執行記錄會顯示可讀取的範本檔名。此函式只讀取範本名稱，不會寄信或修改 Drive 檔案。
8. 若部署帳號尚未核准寄信權限，同樣在編輯器手動執行一次 `authorizeMailAppScope`。
9. 重新部署 Web App，讓目前部署版本套用 `appsscript.json` 的 OAuth 範圍與最新程式碼。
10. 先執行一筆測試寄送，開啟產生的 `importtemplate_vYYYYMMDD.xlsx`，再匯入目標系統，確認空白 `certNo` 也能被接受。

### 「準備寄送」人工對帳

`MailApp.sendEmail` 成功返回只代表 Google 接受寄送請求，**不代表已確認投遞**。若信件請求已被接受、但系統未能把紀錄更新為「已寄出」，該批次會保留為「準備寄送」並停止自動重送，以避免重複寄信。請依下列步驟處理：

1. 記下畫面警告中的批次 ID、筆數與附件名稱；在原本的 `訓練匯出紀錄` 工作表中，以批次 ID 找出整批紀錄。
2. 核對該批所有列的課程、固定收件者、附件名稱與總筆數一致；不得刪除紀錄，也不得只處理部分列。
3. 查核寄件帳號的寄送紀錄、管理員郵件稽核資料與收件者回報。在取得證據前，實際投遞狀態一律視為未知。
4. 若仍無法確認郵件是否由郵件系統送出，整批維持「準備寄送」且不得重送，待取得證據後再處理。
5. 若稽核或收件者證據確認郵件已送出或收到，將該批**全部**列改為「已寄出」，填入實際可確認的寄送時間與最新更新時間，並清空錯誤訊息。
6. 若證據確認信件未被接受或未寄出，將該批**全部**列改為「寄送失敗」，寄送時間保持空白，填入最新更新時間及可追溯的失敗原因。
7. 完成整批對帳後重新開啟或重新整理匯入預覽，確認待寄、已寄及人工確認筆數符合紀錄，再決定是否建立新批次。

請勿將實際收件者 Email 或 Drive 檔案 ID 寫入原始碼或文件。

## 開發慣例

*   **前端**：偏好使用 CDN 引入函式庫（如 Tailwind, SweetAlert2），以減少部屬複雜度。
*   **繁體中文**：所有介面與註解皆使用繁體中文（zh-TW）。
