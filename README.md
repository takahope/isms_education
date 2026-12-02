# 企業資訊安全教育訓練系統 (ISMS Education System)

本專案為基於 Google Apps Script (GAS) 與 Google Sheets 開發的企業內部資訊安全教育訓練平台，涵蓋學員觀看課程影片、課後測驗與成績紀錄、課程管理、即時統計儀表板與催課通知等功能。

完整的系統架構、試算表設定與 GAS 線上部署步驟，請參閱 [GEMINI.md](./GEMINI.md)。

## 本機測試執行說明

本專案提供離線自動化測試與語法檢查，方便在部署至 Google Apps Script 前於本機快速驗證邏輯與檔案契約。

### 前置需求

- **Node.js 18 以上**（建議使用 Node.js 20 LTS 或更新版本，以支援內建的 `node:test` 測試執行器）。
- **無需安裝相依套件**：本專案未使用 `package.json` 或外部測試框架，無需執行 `npm install`，所有測試皆僅使用 Node.js 內建模組。
- **請務必於專案根目錄執行**：`test/*.test.js` 會以相對路徑讀取 `code.js`、`index.html`、`dashboard/code.js` 等受測檔案；若於子目錄（例如 `test/`）執行，將會因找不到檔案而失敗。

### 執行所有測試

於專案根目錄執行：

```bash
node --test test/*.test.js
```

### 執行單一測試檔案

若需針對特定模組除錯，或在未自動展開 `*` 萬用字元的 Shell 環境（例如 Windows CMD）下執行，可直接指定測試檔案路徑：

```bash
node --test test/admin-nav-fab.test.js
```

### 執行 GAS 後端語法檢查

驗證根目錄 `code.js` 無 JavaScript 語法錯誤：

```bash
node --check code.js
```

### 目前測試涵蓋範圍

- `test/admin-nav-fab.test.js`：管理員導覽浮動按鈕與伺服器權限設定
- `test/course-admin.test.js`：課程管理草稿、題庫匯入與發佈
- `test/course-reporting.test.js`：課程統計報表、催課與儀表板通知
- `test/learner-course-list.test.js`：舊課清單與測驗資格判定
- `test/legacy-course-migration.test.js`：舊課遷移預覽、凍結與對帳
- `test/multi-course-learner.test.js`：多課程學員進度同步、測驗評分與前端路由

## 部署與開發參考

- [GEMINI.md](./GEMINI.md)：GAS Web App 部署步驟、OAuth 授權與教育訓練匯入設定
- [AGENTS.md](./AGENTS.md)：專案目錄結構、前後端契約與開發規範
