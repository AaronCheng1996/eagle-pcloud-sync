# eagle-pcloud-sync

[Eagle](https://eagle.cool) 插件：把目前 library 裡已分類的圖片，依照 Eagle 的資料夾結構同步到 pCloud、Google Drive 或 OneDrive。
單向同步，只讀取 Eagle，不會更動它。

*An [Eagle](https://eagle.cool) plugin that backs up a library's filed images to pCloud, Google Drive or OneDrive, following Eagle's folder structure. One-way; the interface is in Traditional Chinese.*

> **目前的測試狀況**
> - pCloud：用真實帳號登入，並驗證過約九千個檔案的備份。上傳、搬移和清理只在模擬的伺服器上測試過。
> - Google Drive 和 OneDrive：全部只在模擬的伺服器上測試過，還沒有用真實帳號試過。

## 安裝

需要 Eagle 4。

1. 下載這個 repo（Code → Download ZIP 後解壓縮，或 `git clone`），放在不會移動的位置。
2. 在 Eagle 工具列打開插件面板，選「開發者選項…」→「匯入本地專案」，選這個資料夾。

更新時換掉資料夾的內容，再重新啟動 Eagle。

## 使用

1. 登入雲端。沒有填 Client ID 的雲端不會出現，見[申請 Client ID](#申請-client-id)。
2. 選一個只放這份備份的雲端資料夾。每個 library 在每個雲端各自記住自己的資料夾。
3. 打開插件會自動檢查變更，展開清單確認後按「同步」。

- 一次登入一個雲端。要換雲端就登出再登入另一個，原本選好的資料夾會記得。
- 同步時可以關掉插件視窗，上傳會繼續；結束 Eagle 則會中斷，下次再同步就會接著做。
- 「完整驗證」用校驗碼比對所有已同步的檔案，第一次需要幾分鐘。
- 「清理雲端」刪除備份資料夾裡 Eagle 沒有的檔案，包括手動放進去的，會先詢問。
  還有變更沒同步，或 Eagle 有項目讀取失敗時，不能清理。

## 規則

- **範圍**：未分類和垃圾桶裡的圖片不同步。放在多個資料夾的圖片，每個資料夾各有一份。
- **已同步**：路徑和大小相同就視為一致。要連內容一起比對，用「完整驗證」。
- **改名、換資料夾**：內容相同的檔案直接在雲端搬移，不重新上傳。
  資料夾整個改名或搬家時，搬移的是資料夾本身，所以雲端的資料夾 ID 和分享連結不變。
- **同資料夾內同名**：最早加入的保留原名，其他的在檔名後加上 Eagle ID。不分大小寫。
- **GIF 轉檔**：雲端同資料夾有同名的 `.webp` 或 `.mp4` 時，視為該 GIF 的轉檔版本，不上傳也不刪除。
  如果之後在 Eagle 把這張 GIF 改名或換資料夾，就對不上了：GIF 會重新上傳，轉檔版本會列為「Eagle 沒有」。

## 各雲端的差別

| | 登入 | 要注意的事 |
|---|---|---|
| pCloud | 電子郵件和密碼（支援驗證碼）、access token，填了 Client ID 還能用瀏覽器 | 用密碼登入時，約兩個月沒使用，或滿兩年，需要重新登入 |
| Google Drive | 瀏覽器 | 插件只看得到自己建立的資料夾和檔案，所以備份資料夾要由插件新增，也不會列出你手動放進去的檔案。清理時刪除的資料夾會連同這些檔案移到垃圾桶，30 天內可以還原 |
| OneDrive | 瀏覽器 | 不接受 `" * : < > ? / \ |` 等字元，名稱裡有的話，雲端上會換成 `_`。公司或學校帳號可能要管理員同意才能登入 |

登入資訊以明文存在 `%APPDATA%\eagle-pcloud-sync\settings.json`，不在插件資料夾裡，打包插件時不會帶出去。密碼不會儲存。

pCloud 用電子郵件和密碼登入時，走的是 pCloud 網站自己用的 API（`user/preparelogin`、`login`、`tfa_login` 等），
官方文件沒有寫，日後可能會變。

## 申請 Client ID

由發布插件的人各申請一次，填進 `js/config.js`，所有使用者共用。這些 ID 是公開資訊。
這個 repo 沒有填，所以預設只有 pCloud 可以用。

### Google Drive

1. 到 [Google Cloud Console](https://console.cloud.google.com/) 建立一個專案，並啟用
   [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com)。
2. 在 [Google Auth Platform](https://console.cloud.google.com/auth/overview) 填應用程式名稱和聯絡信箱，對象（Audience）選「外部」。
3. 在「資料存取權」（Data Access）加入 `.../auth/drive.file`。它不屬於敏感權限，不需要送審敏感權限。
4. 在「目標對象」（Audience）按「發布應用程式」。停在「測試中」的話，每次登入只有 7 天有效。
5. 在「用戶端」（Clients）建立類型為「電腦版應用程式」（Desktop app）的用戶端，
   把 Client ID 和 Client Secret 填進 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`。
   桌面程式的 Client Secret 會跟著插件散布，Google 也不把它當成機密，但登入時一定要帶。

之後不要換專案：`drive.file` 的權限跟著專案走，換了之後插件會看不到以前上傳的檔案。

### OneDrive

1. 到 [Microsoft Entra 系統管理中心](https://entra.microsoft.com/) → 應用程式註冊 → 新增註冊。
   需要有 Entra 目錄（tenant）的帳號；個人的微軟帳號沒有的話，要先註冊 Azure。
2. 支援的帳戶類型選「任何 Entra ID 租用戶 + 個人 Microsoft 帳戶」。
3. 重新導向 URI 的平台選「公用用戶端／原生（行動裝置與桌面）」，填 `http://localhost`。
4. 把「應用程式（用戶端）識別碼」填進 `ONEDRIVE_CLIENT_ID`。不需要建立用戶端密碼。

### pCloud（選用）

到 <https://docs.pcloud.com/my_apps/> 申請，把 Client ID 填進 `PCLOUD_CLIENT_ID`，就會多出「用瀏覽器登入」。Client Secret 不需要，也不要放進來。

## 開發

沒有相依套件。Eagle 4 的插件環境是 Electron 22（Node 16）。

```
npm test
```

測試使用本機模擬的雲端（`test/fake-*.js`），不會連到真正的帳號。同步的測試在三個雲端上各跑一次。

| 檔案 | 內容 |
|---|---|
| `js/library.js` | 讀取 Eagle library |
| `js/clouds/index.js` | 支援的雲端，以及每個雲端要提供的方法。要支援其他雲端，從這裡加 |
| `js/clouds/pcloud.js`、`google-drive.js`、`onedrive.js` | 各雲端的檔案操作 |
| `js/clouds/oauth.js` | Google Drive 和 OneDrive 共用的瀏覽器登入 |
| `js/plan.js` | 比對兩邊，算出要做的事 |
| `js/sync.js` | 執行同步和清理 |
| `js/plugin.js` | 視窗介面 |

## 授權

[MIT](LICENSE)。`img/` 裡的 pCloud、Google Drive 和 OneDrive 標誌屬於各自的公司，只用來標示服務，不在授權範圍內。
這個插件和這些公司、Eagle 都沒有關係。
