const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electron', {
  minimize:  () => ipcRenderer.send('window-minimize'),
  maximize:  () => ipcRenderer.send('window-maximize'),
  close:     () => ipcRenderer.send('window-close'),

  // Minecraft — download & manage versions
  getAvailableVersions: ()      => ipcRenderer.invoke('mc-get-available-versions'),
  getVersions:          ()      => ipcRenderer.invoke('mc-get-versions'),
  installVersion:       (opts)  => ipcRenderer.invoke('mc-install-version', opts),
  deleteVersion:        (opts)  => ipcRenderer.invoke('mc-delete-version', opts),
  installFabric:        (opts)  => ipcRenderer.invoke('mc-install-fabric', opts),
  fabricGetMcVersions:  ()      => ipcRenderer.invoke('fabric-get-mc-versions'),
  forgeGetVersions:     (opts)  => ipcRenderer.invoke('forge-get-versions', opts),
  installForge:         (opts)  => ipcRenderer.invoke('mc-install-forge', opts),
  launch:               (opts)  => ipcRenderer.invoke('mc-launch', opts),

  // Mods
  getMods:        ()     => ipcRenderer.invoke('mc-get-mods'),
  deleteMod:      (opts) => ipcRenderer.invoke('mc-delete-mod', opts),
  openModsFolder: ()     => ipcRenderer.send('open-mods-folder'),
  openMcFolder:   ()     => ipcRenderer.send('open-mc-folder'),

  // Profiles
  profilesGet:          ()      => ipcRenderer.invoke('profiles-get'),
  profilesCreate:       (opts)  => ipcRenderer.invoke('profiles-create', opts),
  profilesUpdate:       (opts)  => ipcRenderer.invoke('profiles-update', opts),
  profilesDelete:       (opts)  => ipcRenderer.invoke('profiles-delete', opts),
  profilesSetActive:    (opts)  => ipcRenderer.invoke('profiles-set-active', opts),
  profilesGetMods:      (opts)  => ipcRenderer.invoke('profiles-get-mods', opts),
  profilesInstallMod:   (opts)  => ipcRenderer.invoke('profiles-install-mod', opts),
  profilesDeleteMod:    (opts)  => ipcRenderer.invoke('profiles-delete-mod', opts),
  profilesOpenFolder:   (opts)  => ipcRenderer.send('profiles-open-mods-folder', opts),
  profilesLaunch:       (opts)  => ipcRenderer.invoke('profiles-launch', opts),

  // Microsoft / Minecraft account
  msStartLogin:    ()      => ipcRenderer.invoke('ms-start-login'),
  msPollLogin:     (opts)  => ipcRenderer.invoke('ms-poll-login', opts),
  msGetAccount:    ()      => ipcRenderer.invoke('ms-get-account'),
  msLogout:        ()      => ipcRenderer.invoke('ms-logout'),

  openExternal:    (url)  => ipcRenderer.invoke('open-external', url),
  showMap:         (show) => ipcRenderer.send('map-toggle', show),
  doUpdate:        (opts) => ipcRenderer.invoke('do-update', opts),
  onUpdateAvailable: (cb) => ipcRenderer.on('update-available', (_, data) => cb(data)),
  fetchSkin:       (url)  => ipcRenderer.invoke('fetch-skin', url),
  uploadSkin:      (opts) => ipcRenderer.invoke('upload-skin', opts),
  pickSkinFile:    ()     => ipcRenderer.invoke('pick-skin-file'),
  pickFile:        (opts) => ipcRenderer.invoke('pick-file', opts),
  installOptiFine: (opts) => ipcRenderer.invoke('mc-install-optifine', opts),
  skinsList:       ()     => ipcRenderer.invoke('skins-list'),
  skinsSave:       (opts) => ipcRenderer.invoke('skins-save', opts),
  skinsDelete:     (opts) => ipcRenderer.invoke('skins-delete', opts),
  skinsGetBase64:  (opts) => ipcRenderer.invoke('skins-get-base64', opts),
  discordPresence: (opts) => ipcRenderer.send('discord-set-presence', opts),

  // Modrinth
  modrinthSearch:      (opts) => ipcRenderer.invoke('modrinth-search', opts),
  modrinthGetVersions: (opts) => ipcRenderer.invoke('modrinth-get-versions', opts),
  modrinthInstall:     (opts) => ipcRenderer.invoke('modrinth-install-mod', opts),

  // Progress events from main process
  onInstallProgress: (cb) => ipcRenderer.on('install-progress', (_, data) => cb(data)),
});
