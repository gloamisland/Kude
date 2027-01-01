use crate::service::Reply;
use serde_json::Value;
use tauri::{AppHandle, Manager};
use windows::{
    core::{w, HSTRING, PCWSTR},
    Win32::{
        Foundation::HWND,
        System::Com::*,
        UI::{Shell::*, WindowsAndMessaging::*},
    },
};

pub fn error(message: &str) {
    if std::env::var_os("TANDEM_HOME").is_some() && std::env::var_os("TANDEM_SMOKE").is_some() {
        eprintln!("Kude 启动失败：{message}");
        return;
    }
    unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(message),
            w!("Kude"),
            MB_ICONERROR | MB_OK,
        );
    }
}
pub fn confirm_exit(state: &str) -> bool {
    let warning = match state {
        "draft" => "还有未发送的内容或未完成的编辑。退出后，未保存的内容会丢失。",
        "busy" => "有操作尚未完成，退出可能会中断操作。",
        _ => "暂时无法确认是否有未保存的内容。",
    };
    let prompt =
        format!("{warning}\n\n退出后，这台电脑上的会话将停止收发协作消息。仍要退出 Kude 吗？");
    unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(prompt),
            w!("退出 Kude"),
            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2,
        ) == IDYES
    }
}
pub fn retry_legacy() -> bool {
    unsafe {
        MessageBoxW(
            None,
            w!("旧版 Kude 或独立网关仍在运行。请先保存草稿，从系统托盘选择「退出并停止本地网关」，再点「重试」。取消会保留当前工作。"),
            w!("Kude"),
            MB_RETRYCANCEL | MB_ICONINFORMATION | MB_DEFBUTTON2,
        ) == IDRETRY
    }
}
pub fn registered(url: &str) -> bool {
    let Some((scheme, _)) = url.split_once("://") else {
        return false;
    };
    if !scheme
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return false;
    }
    use winreg::{enums::HKEY_CLASSES_ROOT, RegKey};
    RegKey::predef(HKEY_CLASSES_ROOT)
        .open_subkey(scheme)
        .is_ok_and(|key| key.get_raw_value("URL Protocol").is_ok())
}
pub fn open(target: &str) -> bool {
    unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &HSTRING::from(target),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
        .0 as usize
            > 32
    }
}
fn pick(parent: HWND, folder: bool) -> windows::core::Result<String> {
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let result = (|| {
            let dialog: IFileOpenDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
            let mut flags = dialog.GetOptions()?
                | FOS_FORCEFILESYSTEM
                | FOS_PATHMUSTEXIST
                | FOS_NOCHANGEDIR
                | FOS_DONTADDTORECENT;
            if folder {
                flags |= FOS_PICKFOLDERS;
                dialog.SetTitle(w!("选择工作目录"))?;
            } else {
                flags |= FOS_FILEMUSTEXIST;
                dialog.SetFileTypes(&[Common::COMDLG_FILTERSPEC {
                    pszName: w!("本机 Agent 驱动"),
                    pszSpec: w!("plugin.json"),
                }])?;
                dialog.SetTitle(w!("选择本机驱动的 plugin.json"))?;
            }
            dialog.SetOptions(flags)?;
            dialog.Show(Some(parent))?;
            let item = dialog.GetResult()?;
            let name = item.GetDisplayName(SIGDN_FILESYSPATH)?;
            let s = name.to_string().unwrap_or_default();
            CoTaskMemFree(Some(name.as_ptr().cast()));
            Ok(s)
        })();
        CoUninitialize();
        result
    }
}
pub fn handle(app: &AppHandle, method: &str, p: &Value) -> Reply {
    let Some(win) = app.get_webview_window("main") else {
        return Err("请在主窗口确认".into());
    };
    if !win.is_visible().unwrap_or(false) {
        return Ok(Value::Null);
    }
    let hwnd = win.hwnd().map_err(|_| "窗口已关闭")?;
    let v = |k: &str| p[k].as_str().unwrap_or("");
    let (title,body)=match method{
        "chooseDirectory"|"chooseDriver"=>{
            if !win.is_focused().unwrap_or(false){return Ok(Value::Null)}
            return Ok(pick(hwnd,method=="chooseDirectory").ok().map(Value::String).unwrap_or(Value::Null))
        },
        "confirmLaunch"=>{
            ("打开工作会话",format!("在终端打开 {}？\n\n{} · {}\n{}\n{}\n\n仅加载此身份的 MCP 工具。请核对工作目录和程序。",v("host"),v("projectName"),v("name"),v("directory"),v("program")))
        },
        "confirmOpen"=>("新建会话",format!("打开 {}？\n\n新建对话后，回到 Kude 选择要接入的会话。",v("label"))),
        "confirmResume"=>("打开历史会话",format!("在 {} 中打开「{}」？\n\n这一步只打开会话，回到 Kude 后仍需勾选并确认接入。",v("label"),v("title"))),
        "confirmPackage"=>{
            let op=match v("method") {"remove"=>"卸载","restore"=>"安装","update"|"upgrade"=>"更新",_ if p["oldVersion"].is_string()=>"更新",_=>"安装"};
            let note=if op=="卸载"{"删除本机驱动，所有项目都将停止使用。保留编程工具中的扩展和会话记录。".to_owned()}
            else if p["path"].is_string(){format!("来源 · {}\nSHA-256 · {}\n\n插件会以你的系统账号运行，可访问本机文件和网络。只有信任该来源时才继续。该操作对本机所有项目生效。",v("path"),v("sha256"))}
            else{"从 Kude 安装包中恢复本机驱动。编程工具中的扩展可单独管理。".into()};
            ("管理本机驱动",format!("{}「{}」{}？\n\n{}",op,v("label"),v("version"),note))
          },
        "confirmExtension"=>("管理 Agent 插件",format!("允许「{}」{}？\n\n该操作会修改本机编程工具的配置，影响使用这个工具的所有项目。\n\n驱动 SHA-256 · {}",v("label"),if v("method")=="extension-uninstall"{"卸载扩展"}else{"安装或更新扩展"},v("sha256"))),
        "confirmDriver" if v("transport")=="registered"=>("连接已登记的会话",format!("允许 {} {} 在项目「{}」中显示本机登记的会话？\n\n来源 · {}\n\n仅使用 Kude 内置连接器，不运行插件目录中的代码。选择并确认会话后才能投递提醒。",v("label"),v("version"),v("projectName"),v("path"))),
        "confirmDriver"=>("安装本机 Agent 驱动",format!("信任并安装 {} {}？\n\n当前项目 · {}\n来源 · {}\n代码 · 同目录的 {}\nSHA-256 · {}\n\n该驱动能发现会话和投递提醒，以当前系统账号运行，可读写文件、访问网络。独立进程不限制这些权限。仅安装你已检查且信任的代码。",v("label"),v("version"),v("projectName"),v("path"),if v("transport")=="process"{"driver.exe"}else{"driver.mjs"},v("sha256"))),
        "openProtocol"=>{
            let state=app.state::<crate::Desktop>();
            return Ok(Value::Bool(state.protocols.get(v("pluginId")).is_some_and(|url|open(url))))
        },
        _=>return Err("不支持的原生请求".into())
    };
    Ok(Value::Bool(unsafe {
        MessageBoxW(
            Some(hwnd),
            &HSTRING::from(body),
            &HSTRING::from(title),
            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2,
        ) == IDYES
    }))
}
