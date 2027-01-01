Target {{installer_target}}
Unicode {{unicode}}
ManifestDPIAware true
RequestExecutionLevel user
SetCompressor /SOLID lzma
!include MUI2.nsh
!include nsDialogs.nsh
!include FileFunc.nsh
!include WordFunc.nsh
!define /redef __NSD_Label_EXSTYLE 0
SetFont "Microsoft YaHei UI" 9
!define APP "Kude"
!define ENTRY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP}"
!define MUI_ICON "{{installer_icon}}"
!define MUI_UNICON "{{installer_icon}}"
Name "${APP}"
OutFile "{{out_file}}"
InstallDir "$LOCALAPPDATA\Programs\${APP}"
BrandingText "Kude    {{version}}"
VIProductVersion "{{version_with_build}}"
VIAddVersionKey "ProductName" "Kude"
VIAddVersionKey "FileDescription" "Kude 安装程序"
VIAddVersionKey "FileVersion" "{{version}}"
VIAddVersionKey "LegalCopyright" "{{copyright}}"
AutoCloseWindow true
ShowInstDetails nevershow
ShowUninstDetails nevershow
Var Stage
Var SwapResult
Var Prior
Var Registered
Var Passive
Var PathBox
Var Shortcut
Var Link
Var Args
Var ValidationError
Var Status
Var Action
Var ErrorLabel
Var AutoUpdate
Var Launch
Var FullWidth
Var FullHeight
Var Content
Var BrowseButton
Var Hint
Var DeleteData
Var DeleteChoice
Var DataState
!macro Surface page panel path browse check error
  System::Call '"$PLUGINSDIR\surface.dll"::Surface(p $HWNDPARENT,i ${page},p ${panel},p ${path},p ${browse},p ${check},p ${error},w "$Hint")v ? c n'
!macroend

!define MUI_CUSTOMFUNCTION_GUIINIT Layout
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.Layout
Page custom Options Confirm
!define MUI_PAGE_CUSTOMFUNCTION_SHOW Progress
!insertmacro MUI_PAGE_INSTFILES
Page custom Complete
UninstPage custom un.Options un.Confirm
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.Progress
!insertmacro MUI_UNPAGE_INSTFILES
UninstPage custom un.Complete
!insertmacro MUI_LANGUAGE "SimpChinese"


; Position in dialog units so the font and display scale determine spacing.
!macro Place handle x y w h
  System::Call '*(i ${x},i ${y},i ${w},i ${h})p.r5'
  System::Call 'user32::MapDialogRect(p $HWNDPARENT,p r5)'
  System::Call '*$5(i.r6,i.r7,i.r8,i.r9)'
  System::Free $5
  System::Call 'user32::SetWindowPos(p ${handle},p 0,i r6,i r7,i r8,i r9,i 20)'
!macroend

!macro Shell prefix
Function ${prefix}LoadHelper
  InitPluginsDir
  File /oname=$PLUGINSDIR\surface.dll "@KUDE_SURFACE@"
FunctionEnd

Function ${prefix}Layout
  ShowWindow $mui.Branding.Text 0
  ShowWindow $mui.Branding.Background 0
  ShowWindow $mui.Line.Standard 0
  SendMessage $mui.Button.Cancel ${WM_SETTEXT} 0 "STR:取消"
  !insertmacro Place $mui.Header.Text 15 6 245 17
  !insertmacro Place $mui.Header.SubText 15 21 250 13
  CreateFont $0 "Microsoft YaHei UI" 12 600
  SendMessage $mui.Header.Text ${WM_SETFONT} $0 1
  SetCtlColors $mui.Header.SubText 555D67 FFFFFF
  GetDlgItem $0 $HWNDPARENT 1018
  !insertmacro Place $0 15 48 300 98
  !insertmacro Place $mui.Button.Next 202 153 55 18
  !insertmacro Place $mui.Button.Cancel 264 153 51 18
  System::Alloc 16
  Pop $5
  System::Call 'user32::GetWindowRect(p $HWNDPARENT,p r5)'
  System::Call '*$5(i.r0,i.r1,i.r3,i.r4)'
  System::Call 'user32::GetClientRect(p $HWNDPARENT,p r5)'
  System::Call '*$5(i,i,i,i.r2)'
  System::Free $5
  IntOp $4 $4 - $1
  IntOp $4 $4 - $2
  IntOp $3 $3 - $0
  IntOp $4 $4 + $7
  IntOp $4 $4 + $9
  IntOp $4 $4 + 20
  StrCpy $FullWidth $3
  StrCpy $FullHeight $4
  ${If} $Passive == 1
    IntOp $4 $4 - $7
    IntOp $0 $7 / 3
    IntOp $4 $4 + $0
  ${EndIf}
  System::Call 'user32::SetWindowPos(p $HWNDPARENT,p 0,i 0,i 0,i r3,i r4,i 22)'
FunctionEnd

Function ${prefix}Progress
  ShowWindow $mui.Button.Back 0
  ShowWindow $mui.Button.Cancel 0
  ShowWindow $mui.Button.Next 0
  SetAutoClose true
  ShowWindow $mui.InstFilesPage.Text 0
  ${If} $Passive == 1
    SendMessage $HWNDPARENT ${WM_SETTEXT} 0 "STR:更新 Kude"
    !insertmacro Place $mui.InstFilesPage.ProgressBar 0 10 300 6
  ${Else}
    !insertmacro Place $mui.InstFilesPage.ProgressBar 0 49 300 6
  ${EndIf}
  !if "${prefix}" == ""
    !insertmacro MUI_HEADER_TEXT "正在$Action Kude" "版本 {{version}}"
  !else
    !insertmacro MUI_HEADER_TEXT "正在卸载 Kude" "正在移除程序文件。"
  !endif
  StrCpy $Hint "interactive"
  !if "${prefix}" == "un."
    StrCpy $Hint "uninstall"
    ${If} $DataState != 0
    ${AndIf} $DeleteData == 0
      StrCpy $Hint "$INSTDIR\data"
    ${EndIf}
  !endif
  ${If} $Passive == 1
    StrCpy $Hint ""
  ${EndIf}
  !insertmacro Surface 5 $mui.InstFilesPage 0 0 0 0
FunctionEnd

!if "${prefix}" == ""
Function .onInstFailed
!else
Function un.onUninstFailed
!endif
  System::Call 'user32::SetWindowPos(p $HWNDPARENT,p 0,i 0,i 0,i $FullWidth,i $FullHeight,i 22)'
  ShowWindow $mui.Button.Next 5
  EnableWindow $mui.Button.Next 1
  SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:关闭"
  ShowWindow $mui.InstFilesPage.Text 5
  ${NSD_GetText} $mui.InstFilesPage.Text $Hint
  !insertmacro Surface 6 $mui.InstFilesPage 0 0 0 0
FunctionEnd
!macroend
!insertmacro Shell ""
!insertmacro Shell "un."

!macro Label y height text color
  ${NSD_CreateLabel} 0 ${y} 100% ${height} "${text}"
  Pop $0
  SetCtlColors $0 ${color} F0F0F0
!macroend

!macro Dialog
  nsDialogs::Create 1018
  Pop $0
  StrCpy $Content $0
  SetCtlColors $0 1C2026 F0F0F0
  ShowWindow $mui.Button.Back 0
  ShowWindow $mui.Button.Next 5
!macroend

Function un.DataState
  System::Call '"$PLUGINSDIR\surface.dll"::LocalData(w "$INSTDIR",i 0)i.r0 ? c n'
  StrCpy $DataState $0
FunctionEnd

Function un.Options
  StrCpy $DeleteData 0
  StrCpy $DeleteChoice 0
  Call un.DataState
  !insertmacro MUI_HEADER_TEXT "卸载 Kude" "将移除 Kude 程序和快捷方式。"
  !insertmacro Dialog
  StrCpy $PathBox 0
  ${If} $DataState != 0
    !insertmacro Label 7u 14u "本机数据位置" 20242A
    ${NSD_CreateText} 0 27u 100% 17u "$INSTDIR\data"
    Pop $PathBox
    SendMessage $PathBox ${EM_SETREADONLY} 1 0
  ${EndIf}
  StrCpy $Hint ""
  ${If} $DataState == 1
    ${NSD_CreateCheckbox} 0 55u 100% 17u "同时删除本机数据"
    Pop $DeleteChoice
    ${NSD_OnClick} $DeleteChoice un.ToggleDelete
  ${Else}
    StrCpy $Hint "无法确认文件夹归属，卸载时会保留此目录。"
    ${If} $DataState == 0
      StrCpy $Hint "未找到本机数据文件夹。"
    ${EndIf}
    !insertmacro Label 55u 30u "$Hint" 525B65
  ${EndIf}
  SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:卸载"
  !insertmacro Surface 2 $Content $PathBox 0 $DeleteChoice 0
  nsDialogs::Show
FunctionEnd

Function un.ToggleDelete
  Pop $0
  ${NSD_GetState} $DeleteChoice $0
  ${If} $0 == 1
    SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:卸载并删除数据…"
  ${Else}
    SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:卸载"
  ${EndIf}
FunctionEnd

Function un.Confirm
  StrCpy $DeleteData 0
  ${If} $DeleteChoice != 0
    ${NSD_GetState} $DeleteChoice $0
    ${If} $0 == 1
      StrCpy $Hint "卸载并永久删除以下文件夹中的全部内容？$\r$\n$\r$\n$INSTDIR\data$\r$\n$\r$\n本机项目、消息、附件、身份和设置将被删除。未同步的内容无法恢复。此操作不会删除团队服务器上的数据。"
      ; MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2 (default No)
      System::Call 'user32::MessageBoxW(p $HWNDPARENT,w "$Hint",w "卸载 Kude",i 0x134)i.r0'
      StrCmp $0 6 confirmed
      ${NSD_SetState} $DeleteChoice 0
      SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:卸载"
      System::Call 'user32::SetFocus(p $DeleteChoice)'
      Abort
      confirmed:
      StrCpy $DeleteData 1
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.Complete
  Call un.DataState
  StrCpy $Hint ""
  StrCpy $Link 0
  StrCpy $PathBox 0
  StrCpy $Status "已移除 Kude 程序。"
  ${If} $DeleteData == 1
    ${If} $DataState == 0
      StrCpy $Status "已删除本机数据。"
    ${Else}
      StrCpy $Status "部分本机数据未能清除。"
      StrCpy $Hint "请检查此文件夹，关闭占用文件的程序后手动清理。"
    ${EndIf}
  ${ElseIf} $DataState == 1
    StrCpy $Status "项目、消息和附件已保留在这台电脑上。"
  ${ElseIf} $DataState != 0
    StrCpy $Status "原数据文件夹未删除。"
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "已卸载 Kude" "$Status"
  !insertmacro Dialog
  ShowWindow $mui.Button.Cancel 0
  !insertmacro Place $mui.Button.Next 260 153 55 18
  ${If} $DataState != 0
    !insertmacro Label 9u 14u "本机数据位置" 20242A
    ${NSD_CreateText} 0 29u 100% 17u "$INSTDIR\data"
    Pop $PathBox
    SendMessage $PathBox ${EM_SETREADONLY} 1 0
    !insertmacro Label 50u 21u "$Hint" 525B65
    ${If} $DataState == 1
      ${NSD_CreateButton} 140u 75u 95u 18u "打开文件夹"
      Pop $Link
      ${NSD_OnClick} $Link un.ShowData
    ${EndIf}
  ${EndIf}
  SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:关闭"
  !insertmacro Surface 4 $Content $PathBox 0 $Link 0
  nsDialogs::Show
FunctionEnd

Function un.ShowData
  Pop $0
  ${If} ${FileExists} "$INSTDIR\data\*.*"
    ExecShell "open" "$INSTDIR\data"
  ${Else}
    MessageBox MB_OK "未找到数据文件夹。"
  ${EndIf}
FunctionEnd

Function Complete
  Call SkipPassive
  !insertmacro MUI_HEADER_TEXT "Kude $Action完成" "版本 {{version}}"
  !insertmacro Dialog
  ShowWindow $mui.Button.Cancel 0
  !insertmacro Place $mui.Button.Next 260 153 55 18
  ${NSD_CreateButton} 161u 65u 65u 19u "关闭"
  Pop $Link
  ${NSD_OnClick} $Link CloseOnly
  StrCpy $Launch 1
  SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:打开 Kude"
  StrCpy $Hint ""
  !insertmacro Surface 3 $Content 0 0 $Link 0
  nsDialogs::Show
FunctionEnd

Function CloseOnly
  Pop $0
  StrCpy $Launch 0
  System::Call 'user32::PostMessage(p $mui.Button.Next,i ${BM_CLICK},p 0,p 0)'
FunctionEnd

Function un.onInit
  Call un.LoadHelper
FunctionEnd

Function .onInit
  Call LoadHelper
  SetRegView 64
  ${GetParameters} $Args
  StrCpy $Passive 0
  StrCpy $AutoUpdate 0
  ${GetOptions} $Args "/P" $0
  ${IfNot} ${Errors}
    StrCpy $Passive 1
    SetAutoClose true
  ${EndIf}
  ClearErrors
  ${GetOptions} $Args "/UPDATE" $0
  ${IfNot} ${Errors}
    StrCpy $AutoUpdate 1
  ${EndIf}
  ClearErrors
  ReadRegStr $Registered HKCU "${ENTRY}" "InstallLocation"
  ReadRegStr $Prior HKCU "${ENTRY}" "DisplayVersion"
  StrCpy $Action "安装"
  StrCpy $Status "版本 {{version}}   ·   仅为当前用户安装"
  StrCpy $Shortcut 0
  ${If} $Registered != ""
    StrCpy $INSTDIR $Registered
    IfFileExists "$DESKTOP\${APP}.lnk" 0 +2
    StrCpy $Shortcut 1
    ${VersionCompare} "$Prior" "{{version}}" $0
    ${If} $0 == 1
      MessageBox MB_OK|MB_ICONSTOP "已安装更新的版本 $Prior，请使用最新安装包。" /SD IDOK
      Abort
    ${ElseIf} $0 == 0
      StrCpy $Action "安装"
      StrCpy $Status "已安装 {{version}} 版"
    ${Else}
      StrCpy $Action "更新"
      StrCpy $Status "$Prior    →    {{version}}"
    ${EndIf}
  ${ElseIf} $AutoUpdate == 1
    Abort
  ${EndIf}
FunctionEnd

Function SkipPassive
  StrCmp $Passive 1 0 +2
  Abort
FunctionEnd

Function PathChanged
  Pop $0
  ${NSD_SetText} $ErrorLabel ""
FunctionEnd

Function Browse
  ${NSD_GetText} $PathBox $0
  Pop $1
  nsDialogs::SelectFolderDialog "选择 Kude 安装位置" "$0"
  Pop $0
  StrCmp $0 "error" +2
  ${NSD_SetText} $PathBox $0
FunctionEnd

Function Options
  Call SkipPassive
  SendMessage $HWNDPARENT ${WM_SETTEXT} 0 "STR:$Action Kude"
  !insertmacro MUI_HEADER_TEXT "$Action Kude" "$Status"
  !insertmacro Dialog
  !insertmacro Label 5u 13u "安装位置" 20242A
  ${If} $Registered == ""
    ${NSD_CreateText} 0 23u 78% 17u "$INSTDIR"
    Pop $PathBox
    ${NSD_CreateBrowseButton} 80% 22u 20% 19u "浏览…"
    Pop $0
    StrCpy $BrowseButton $0
    ${NSD_OnClick} $0 Browse
    ${NSD_OnChange} $PathBox PathChanged
  ${Else}
    ${NSD_CreateText} 0 23u 100% 17u "$INSTDIR"
    Pop $PathBox
    SendMessage $PathBox ${EM_SETREADONLY} 1 0
  ${EndIf}
  ${If} $Registered == ""
    ${NSD_CreateCheckbox} 0 50u 100% 14u "创建桌面快捷方式"
    Pop $Link
    ${NSD_SetState} $Link $Shortcut
  ${Else}
    !insertmacro Label 48u 24u "只替换程序文件，保留项目数据和现有设置。" 515B66
  ${EndIf}
  ${NSD_CreateLabel} 0 83u 100% 15u ""
  Pop $ErrorLabel
  SetCtlColors $ErrorLabel B42318 F0F0F0
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$Action"
  System::Call 'user32::SetFocus(p $mui.Button.Next)'
  ${If} $Registered == ""
    StrCpy $Hint ""
    !insertmacro Surface 0 $Content $PathBox $BrowseButton $Link $ErrorLabel
  ${Else}
    StrCpy $Hint "项目数据和设置将保留。"
    ${If} $Action == "安装"
      StrCpy $Hint "将在原位置覆盖程序文件，保留项目数据和设置。"
    ${EndIf}
    !insertmacro Surface 1 $Content $PathBox 0 0 $ErrorLabel
  ${EndIf}
  nsDialogs::Show
FunctionEnd

Function Validate
  StrCpy $ValidationError "请输入完整路径，例如 D:\Software\Kude。"
  StrCpy $0 "$INSTDIR" 2 1
  StrCmp $0 ":\" 0 invalid
  System::Call 'kernel32::GetFullPathNameW(w "$INSTDIR", i ${NSIS_MAX_STRLEN}, w .r1, p 0) i.r2'
  IntCmp $2 0 invalid invalid
  IntCmp $2 ${NSIS_MAX_STRLEN} invalid 0 invalid
  StrCpy $INSTDIR $1
  StrCpy $0 $INSTDIR 1 -1
  StrCmp $0 "\" 0 +2
  StrCpy $INSTDIR $INSTDIR -1
  StrLen $0 $INSTDIR
  StrCpy $ValidationError "请为 Kude 选择单独的文件夹，不能直接安装到这里。"
  IntCmp $0 3 invalid invalid
  StrCmp $INSTDIR "$WINDIR" invalid
  StrCmp $INSTDIR "$PROFILE" invalid
  StrCmp $INSTDIR "$DESKTOP" invalid
  StrCpy $ValidationError "请选择 Kude 安装文件夹，不要选择项目数据目录。"
  IfFileExists "$INSTDIR\workspace.sqlite" invalid
  StrCpy $ValidationError "请选择单独的安装目录，避免覆盖其他程序。"
  ${If} $Registered == ""
    IfFileExists "$INSTDIR\Kude.exe" invalid
    IfFileExists "$INSTDIR\uninstall.exe" invalid
    ; A previous uninstall may have preserved unrelated files in a resource folder.
    {{#each resources}}
    IfFileExists "$INSTDIR\\{{this.[1]}}" invalid
    {{/each}}
  ${EndIf}
  StrCpy $ValidationError "无法使用 data 文件夹。请检查是否存在同名文件或目录链接。"
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\data") i.r0'
  ${If} $0 != -1
    IntOp $0 $0 & 0x410
    IntCmp $0 16 +2
    Goto invalid
  ${EndIf}
  StrCpy $ValidationError "无法写入此文件夹，请检查目录权限。"
  CreateDirectory "$INSTDIR"
  ClearErrors
  GetTempFileName $0 "$INSTDIR"
  IfErrors invalid
  Delete "$0"
  StrCpy $ValidationError ""
  invalid:
FunctionEnd

Function Confirm
  ${NSD_GetText} $PathBox $INSTDIR
  ${If} $Registered == ""
    ${NSD_GetState} $Link $Shortcut
  ${EndIf}
  Call Validate
  ${If} $ValidationError != ""
    ${NSD_SetText} $ErrorLabel "$ValidationError"
    Abort
  ${EndIf}
FunctionEnd

!macro StageStart
  ClearErrors
  GetTempFileName $Stage "$INSTDIR"
  IfErrors stageError
  Delete "$Stage"
  System::Call 'kernel32::CreateDirectoryW(w "$Stage",p 0)i.r0'
  StrCmp $0 1 stageReady
  stageError:
  Abort "无法创建临时目录。请检查安装位置的权限和可用空间。"
  stageReady:
!macroend

!macro Swap remove
  swapRetry:
  StrCpy $0 -1
  System::Call '"$PLUGINSDIR\surface.dll"::SwapPayload(w "$INSTDIR",w "$Stage",i ${remove})i.r0 ? c n'
  StrCpy $SwapResult $0
  StrCmp $SwapResult 1 0 swapEnd
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "程序文件正被使用或无法写入。请从系统托盘退出 Kude，关闭使用 Kude 插件的应用，然后重试。" /SD IDCANCEL IDRETRY swapRetry
  swapEnd:
!macroend

!macro CheckSwap
  StrCmp $SwapResult 0 swapDone
  StrCmp $SwapResult 5 0 +3
  MessageBox MB_OK|MB_ICONEXCLAMATION "程序文件已处理，但部分旧文件未清理。请关闭占用程序后检查临时目录：$Stage" /SD IDOK
  Goto swapDone
  StrCmp $SwapResult 4 0 +2
  Abort "无法还原所有文件，请保留备份并重试。备份位置：$Stage"
  StrCmp $SwapResult 2 0 +2
  Abort "程序目录中有只读文件、同名目录或文件夹链接。请检查后重试。"
  StrCmp $SwapResult 1 0 +2
  Abort "文件仍在使用中。退出 Kude 和相关插件后重试。"
  Abort "安装包未能完整解压。请检查磁盘空间或重新下载安装包。"
  swapDone:
!macroend

Section
  Call Validate
  ${If} $ValidationError != ""
    Abort "$ValidationError"
  ${EndIf}
  !ifndef TEST_BUILD
    ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
    ReadRegStr $1 HKCU "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
    ${If} "$0$1" == ""
      MessageBox MB_YESNO|MB_ICONQUESTION "Kude 需要 Microsoft Edge WebView2。打开官方下载页？安装后请重新运行此安装包。" /SD IDNO IDNO +2
      ExecShell "open" "https://developer.microsoft.com/microsoft-edge/webview2/"
      Abort "需要先安装 Microsoft Edge WebView2，再运行安装包。"
    ${EndIf}
  !endif
  SetOutPath "$INSTDIR"
  ClearErrors
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\data") i.r0'
  StrCmp $0 -1 0 dataReady
  System::Call 'kernel32::CreateDirectoryW(w "$INSTDIR\data",p 0)i.r0'
  StrCmp $0 1 +2
  Abort "创建数据文件夹失败，请检查目录权限。"
  FileOpen $0 "$INSTDIR\data\.kude-local" a
  IfErrors dataReady
  FileClose $0
  dataReady:
  !insertmacro StageStart
  SetOutPath "$Stage"
  SetOverwrite try
  ClearErrors
  File /oname=Kude.exe "{{main_binary_path}}"
  {{#each resources_dirs}}
  CreateDirectory "$Stage\\{{this}}"
  {{/each}}
  {{#each resources}}
  File "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}
  WriteUninstaller "$Stage\uninstall.exe"
  StrCpy $SwapResult 3
  IfErrors stageCleanup
  SetOutPath "$INSTDIR"
  !insertmacro Swap 0
  stageCleanup:
  SetOutPath "$INSTDIR"
  Delete "$Stage\Kude.exe"
  Delete "$Stage\uninstall.exe"
  {{#each resources}}
  Delete "$Stage\\{{this.[1]}}"
  {{/each}}
  {{#each resources_ancestors}}
  RMDir "$Stage\\{{this}}"
  {{/each}}
  RMDir "$Stage"
  !insertmacro CheckSwap
  ClearErrors
  WriteRegStr HKCU "${ENTRY}" "DisplayName" "${APP}"
  WriteRegStr HKCU "${ENTRY}" "DisplayVersion" "{{version}}"
  WriteRegStr HKCU "${ENTRY}" "Publisher" "Kude"
  WriteRegStr HKCU "${ENTRY}" "DisplayIcon" "$INSTDIR\Kude.exe"
  WriteRegStr HKCU "${ENTRY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${ENTRY}" "UninstallString" '$\"$INSTDIR\uninstall.exe$\"'
  WriteRegDWORD HKCU "${ENTRY}" "NoModify" 1
  WriteRegDWORD HKCU "${ENTRY}" "NoRepair" 1
  !ifndef TEST_BUILD
    CreateShortcut "$SMPROGRAMS\Kude.lnk" "$INSTDIR\Kude.exe"
    ${If} $Shortcut == 1
      CreateShortcut "$DESKTOP\Kude.lnk" "$INSTDIR\Kude.exe"
    ${Else}
      Delete "$DESKTOP\Kude.lnk"
    ${EndIf}
  !endif
SectionEnd

Function .onInstSuccess
  !ifndef TEST_BUILD
    ${If} $AutoUpdate == 1
    ${OrIf} $Launch == 1
      Exec '"$INSTDIR\Kude.exe"'
    ${EndIf}
  !endif
FunctionEnd

Section "Uninstall"
  SetRegView 64
  ReadRegStr $0 HKCU "${ENTRY}" "InstallLocation"
  StrCmp $0 "$INSTDIR" +2
  Abort "请在 Windows 设置的“已安装的应用”中卸载 Kude。"
  !insertmacro StageStart
  !insertmacro Swap 1
  RMDir "$Stage"
  !insertmacro CheckSwap
  {{#each resources_ancestors}}
  RMDir "$INSTDIR\\{{this}}"
  {{/each}}
  !ifndef TEST_BUILD
    Delete "$SMPROGRAMS\Kude.lnk"
    Delete "$DESKTOP\Kude.lnk"
  !endif
  ${If} $DeleteData == 1
    IfSilent keepData
    System::Call '"$PLUGINSDIR\surface.dll"::LocalData(w "$INSTDIR",i 1)i.r0 ? c n'
    keepData:
  ${EndIf}
  DeleteRegKey HKCU "${ENTRY}"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
