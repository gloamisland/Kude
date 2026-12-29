using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using Microsoft.Win32;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

[assembly: AssemblyTitle("Kude Setup")]
[assembly: AssemblyProduct("Kude")]
[assembly: AssemblyDescription("Kude Setup")]

public sealed class Setup {
    [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
    static extern int SetCurrentProcessExplicitAppUserModelID(string id);

    static readonly Assembly App = typeof(Setup).Assembly;
    static readonly string VersionText = App.GetName().Version.ToString(3);
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    const string Registration=@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Kude";
    static readonly bool Chinese = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
    static string T(string zh,string en) { return Chinese ? zh : en; }
    static string Full(string path) { return Path.GetFullPath(path).TrimEnd('\\'); }
    static bool Same(string a, string b) { return String.Equals(Full(a),Full(b),StringComparison.OrdinalIgnoreCase); }
    static bool Within(string root,string path) {
        return Same(root,path) || Full(path).StartsWith(Full(root)+"\\",StringComparison.OrdinalIgnoreCase);
    }
    static string UserFolder(Environment.SpecialFolder id) { return Environment.GetFolderPath(id); }
    static string Field(string file,string key) {
        if(!File.Exists(file))return null;
        var obj=Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(file));
        return obj.ContainsKey(key) ? obj[key] as string : null;
    }
    static void Record(string path,object value) {
        Directory.CreateDirectory(Path.GetDirectoryName(path));
        var temp=path+"."+Guid.NewGuid().ToString("N")+".tmp";
        File.WriteAllText(temp,Json.Serialize(value));
        if(File.Exists(path))File.Replace(temp,path,null);
        else File.Move(temp,path);
    }
    static string Digest(string path) {
        using(var hash=SHA256.Create())
        using(var input=File.OpenRead(path)) return Convert.ToBase64String(hash.ComputeHash(input));
    }
    static void Plain(string path) {
        if((File.Exists(path)||Directory.Exists(path)) && (File.GetAttributes(path)&FileAttributes.ReparsePoint)!=0)
            throw new IOException(T("请选择普通文件夹。","Choose a regular folder."));
    }

    readonly string source, previous, profile, preference, legacyRoot;
    readonly bool external;
    string data;
    bool existingData;
    readonly string[] links;
    // Use Unicode shell links, including when the system code page cannot represent the chosen folder.
    [ComImport,Guid("00021401-0000-0000-C000-000000000046")]
    class ShellLink {}
    [ComImport,Guid("000214F9-0000-0000-C000-000000000046"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellLinkW {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder path,int count,IntPtr data,uint flags);
        void GetIDList(out IntPtr id);
        void SetIDList(IntPtr id);
        void GetDescription(IntPtr text,int length);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
        void GetWorkingDirectory(IntPtr text,int length);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string directory);
        void GetArguments(IntPtr text,int length);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string arguments);
        void GetHotkey(out short key);
        void SetHotkey(short key);
        void GetShowCmd(out int command);
        void SetShowCmd(int command);
        void GetIconLocation(IntPtr text,int length,out int index);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path,int index);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path,uint reserved);
        void Resolve(IntPtr window,uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
    }
    public static string ShortcutTarget(string file) {
        Plain(file);
        var link=(IShellLinkW)new ShellLink();
        try {
            ((System.Runtime.InteropServices.ComTypes.IPersistFile)link).Load(file,0);
            var path=new System.Text.StringBuilder(32768);
            link.GetPath(path,path.Capacity,IntPtr.Zero,4);
            if(path.Length==0)throw new IOException(T("无法确认快捷方式的目标。","Could not check shortcut target."));
            return path.ToString();
        } finally { Marshal.FinalReleaseComObject(link); }
    }
    static void WriteShortcut(string file,string program) {
        Plain(file);
        var link=(IShellLinkW)new ShellLink();
        try {
            link.SetPath(program);
            link.SetWorkingDirectory(Path.GetDirectoryName(program));
            link.SetIconLocation(program,0);
            link.SetDescription("Kude "+VersionText);
            ((System.Runtime.InteropServices.ComTypes.IPersistFile)link).Save(file,true);
        } finally { Marshal.FinalReleaseComObject(link); }
    }
    public Exception LastInstallError { get; private set; }
    public string InstalledProgram { get; private set; }
    public Setup(string folder,string local,string home,string desktop,string programs,string custom) {
        source=Full(folder);
        preference=Path.Combine(local,"Kude","install-location.json");
        previous=Full(Field(preference,"root") ?? Path.Combine(local,"Programs","Kude"));
        legacyRoot=Path.Combine(local,"Programs","AgentWorkspace");
        links=new[]{desktop,programs};
        external=!String.IsNullOrEmpty(custom);
        profile=Full(external?custom:Path.Combine(home,".tandem"));
        data=external?profile:(Field(preference,"data")??profile);
        existingData=Directory.Exists(data);

    }

    static bool HasWebView() {
        const string client=@"\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
        foreach(string prefix in new[]{@"HKEY_CURRENT_USER\Software",@"HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node"}){
            Version v;
            if(Version.TryParse(Registry.GetValue(prefix+client,"pv",null) as string,out v)
                && v>new Version(0,0,0,0))return true;
        }
        return false;
    }

    static string LocalNodeIssue() {
        int highest=0;
        bool found=false;
        foreach(var item in (Environment.GetEnvironmentVariable("PATH")??"").Split(';')){
            var dir=item.Trim('"');
            if(!Regex.IsMatch(dir,@"^[a-zA-Z]:[\\/]"))continue;
            try {
                var node=Path.Combine(dir,"node.exe");
                if(!File.Exists(node))continue;
                found=true;
                highest=Math.Max(highest,FileVersionInfo.GetVersionInfo(node).FileMajorPart);
                if(highest>=24)return null;
            } catch(IOException) {} catch(UnauthorizedAccessException) {} catch(ArgumentException) {}
        }
        var reason=highest>0
            ? T("检测到 Node.js "+highest+"。","Found Node.js "+highest+". ")
            : found ? T("无法确认 Node.js 版本。","Could not verify the Node.js version. ")
                    : T("未在 PATH 中找到 Node.js。","Node.js was not found on PATH. ");
        return reason+T("精简版需要 Node.js 24 或更高版本。可直接使用完整版，或配置好 PATH 后重新打开安装程序。",
            "Lite needs Node.js 24 or later. Use the full installer or reopen Setup after updating PATH.");
    }

    static void CheckLocalNode() {
        string issue=LocalNodeIssue();
        if(issue!=null)throw new IOException(issue);
    }

    static Dictionary<string,string> Inventory() {
        using(var reader=new StreamReader(App.GetManifestResourceStream("files.json")))
            return Json.Deserialize<Dictionary<string,string>>(reader.ReadToEnd());
    }

    static bool Standalone { get { return App.GetManifestResourceInfo("payload.zip")!=null; } }

    bool Available(string root) {
        foreach(string item in Directory.EnumerateFileSystemEntries(root)) {
            if(Standalone && Same(root,source) && File.Exists(item) &&
                Same(item,Path.Combine(source,Path.GetFileName(App.Location))))continue;
            // An interrupted setup may have left a staging folder. Never reuse or remove it.
            if(Directory.Exists(item) && Regex.IsMatch(Path.GetFileName(item),@"^\.install-[0-9a-f]{32}$"))continue;
            return false;
        }
        return true;
    }

    static void CommitFolder(string staging,string target) {
        for(int attempt=0;;attempt++) {
            try { Directory.Move(staging,target);return; }
            catch(Exception ex) {
                int code=ex.HResult&65535;
                if(!(ex is IOException || ex is UnauthorizedAccessException) ||
                    (code!=5 && code!=32 && code!=33))throw;
                if(attempt==5 || Directory.Exists(target))
                    throw new IOException(T("无法将临时文件夹重命名为 "+target+"。请关闭占用该目录的程序后重试，或选择有修改权限的目录。",
                        "Cannot rename the temporary folder to "+target+". Close apps using it and retry, or choose a folder you can modify."),ex);
                System.Threading.Thread.Sleep(100<<attempt);
            }
        }
    }

    static void CheckRepair(string target,Dictionary<string,string> expected) {
        string manifest=Path.Combine(target,"kude-install.json");
        Plain(manifest);
        if(!File.Exists(manifest))throw new IOException(T("版本目录已被占用，缺少安装记录。","Version directory has no installation record."));
        var prior=Json.Deserialize<Dictionary<string,string>>(File.ReadAllText(manifest));
        foreach(var item in expected) {
            string hash;
            if(prior==null || prior.Count!=expected.Count || !prior.TryGetValue(item.Key,out hash) || hash!=item.Value)
                throw new IOException(T("已安装同版本的其他构建，请先卸载并保留数据。","A different build is installed. Uninstall it first and keep your data."));
            string path=Path.Combine(target,item.Key);
            for(string p=path;!Same(p,target);p=Path.GetDirectoryName(p))Plain(p);
            if(File.Exists(path) && Digest(path)!=hash)
                throw new IOException(T("安装文件已被修改，请先备份并卸载。","An installed file has changed. Back it up before uninstalling."));
        }
    }

    void CopyVersion(string root,string target) {
        bool exists=Directory.Exists(target);
        string staging=exists?target:Path.Combine(root,".install-"+Guid.NewGuid().ToString("N"));
        var files=Inventory();
        bool lite=files.ContainsKey(@"resources\runtime\system-node");
        if(lite)CheckLocalNode();
        using(var payload=App.GetManifestResourceStream("payload.zip"))
        using(var archive=payload==null?null:new ZipArchive(payload,ZipArchiveMode.Read)){
            var prefix="Kude-"+VersionText+"-win-x64"+(lite?"-lite":"")+"/";
            if(archive==null)files.Add("KudeSetup.exe",Digest(Path.Combine(source,"KudeSetup.exe")));
            if(exists)CheckRepair(target,files);
            bool created=false;
            try {
                if(!exists){Directory.CreateDirectory(staging);created=true;}
                foreach(var entry in files) {
                    string path=Path.Combine(staging,entry.Key);
                    if(exists && File.Exists(path))continue;
                    string outputPath=exists ? path+".repair-"+Guid.NewGuid().ToString("N") : path;
                    try {
                        Directory.CreateDirectory(Path.GetDirectoryName(path));
                        if(archive==null)File.Copy(Path.Combine(source,entry.Key),outputPath);
                        else {
                            // Only materialize files from the build manifest, never archive-supplied paths.
                            var file=archive.GetEntry(prefix+entry.Key.Replace('\\','/'));
                            if(file==null)throw new IOException(T("安装包不完整。","Incomplete installation package."));
                            using(var input=file.Open())
                            using(var output=new FileStream(outputPath,FileMode.CreateNew,FileAccess.Write))
                                input.CopyTo(output);
                        }
                        if(Digest(outputPath)!=entry.Value)
                            throw new IOException(T("安装包不完整或同版本内容不同。","Incomplete package or different build already installed."));
                        if(exists)File.Move(outputPath,path);
                    } finally {
                        if(exists && File.Exists(outputPath))File.Delete(outputPath);
                    }
                }
                if(!exists) {
                    Record(Path.Combine(staging,"kude-install.json"),files);
                    CommitFolder(staging,target);
                    created=false;
                }
            } finally {
                // Preserve the original failure if a scanner still holds an extracted file.
                if(created) {
                    try { Plain(staging); Directory.Delete(staging,true); }
                    catch(IOException) {} catch(UnauthorizedAccessException) {}
                }
            }
        }
    }

    static void CreatePrivateFolder(string destination) {
        Plain(destination);
        if(Directory.Exists(destination)||File.Exists(destination))
            throw new IOException(T("目标数据目录已存在，请检查安装位置。","The destination data folder already exists."));
        var acl=new DirectorySecurity();
        acl.SetAccessRuleProtection(true,false);
        acl.AddAccessRule(new FileSystemAccessRule(WindowsIdentity.GetCurrent().User,FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow));
        Directory.CreateDirectory(destination,acl);
    }

    public void LocateData(string path) {
        if(external || existingData || Field(preference,"data")==null)
            throw new IOException(T("当前无需重新定位数据。","Your data folder is already available."));
        var folder=Full(path);
        string database=Path.Combine(folder,"workspace.sqlite");
        Plain(folder);
        Plain(database);
        if(!File.Exists(database) || Within(Path.Combine(previous,VersionText),folder))
            throw new IOException(T("请选择包含 workspace.sqlite 的原 Kude 数据文件夹。","Select the original Kude folder containing workspace.sqlite."));
        data=folder;
        existingData=true;
    }

    bool registerSystem;
    static Action RestoreFile(string path) {
        Plain(path);
        byte[] original=File.Exists(path)?File.ReadAllBytes(path):null;
        return delegate {
            Plain(path);
            if(original==null) { if(File.Exists(path))File.Delete(path); }
            else File.WriteAllBytes(path,original);
        };
    }
    public void Install(string path) {
        if(!external && Field(preference,"data")!=null && !Directory.Exists(data))
            throw new IOException(T("原数据目录不可用，请恢复该路径后重试。仍可卸载程序。","Restore the original data folder before installing. You can still uninstall."));
        if(!Regex.IsMatch(path,@"^[a-zA-Z]:\\[^\\]") || Regex.IsMatch(path.Substring(2),@"[:*?""<>|%]|[ .](\\|$)"))
            throw new IOException(T("请输入完整的本地文件夹路径。","Enter a full local folder path."));
        var root=Full(path);
        if(!Same(previous,root) && File.Exists(Path.Combine(previous,"installed.json")))
            throw new IOException(T("更新沿用原安装位置。更换目录前请先卸载，数据将保留在原位置。","Updates use the current folder. Uninstall before moving the app. Data stays at its original location."));
        var drive=new DriveInfo(root.Substring(0,1));
        if(!drive.IsReady || drive.DriveType!=DriveType.Fixed)
            throw new IOException(T("请选择本机固定磁盘上的文件夹。","Choose a folder on a local fixed drive."));
        if(!Standalone && Within(source,root))
            throw new IOException(T("请在便携版目录之外安装。","Choose a folder outside the portable copy."));
        if(Within(profile,root) || Within(data,root) || Within(Path.Combine(root,VersionText),data))
            throw new IOException(T("不能安装到 Kude 数据目录内。","Choose a folder outside Kude’s data folder."));
        string target=Path.Combine(root,VersionText), marker=Path.Combine(root,"installed.json");
        Plain(root); Plain(target); Plain(marker);
        if(File.Exists(marker)) {
            if(new Version(Field(marker,"version"))>new Version(VersionText))
                throw new IOException(T("已安装更高版本。","A newer version is installed."));
        } else if(Directory.Exists(root) && !Available(root) && !Directory.Exists(target)
                  && !(File.Exists(preference) && Same(previous,root) && existingData)) {
            throw new IOException(T("请选择空文件夹或现有 Kude 安装目录。","Choose an empty folder or an existing Kude installation."));
        }
        foreach(string location in links) {
            var link=Path.Combine(location,"Kude.lnk");
            if(!File.Exists(link))continue;
            string old=ShortcutTarget(link);
            if(!Within(previous,old)||!String.Equals(Path.GetFileName(old),"Kude.exe",StringComparison.OrdinalIgnoreCase))
                throw new IOException(T("已有同名快捷方式属于其他应用。","Existing shortcut belongs to another application."));
        }
        try { CopyVersion(root,target); }
        catch(UnauthorizedAccessException ex) {
            throw new IOException(T("无法在 "+root+" 写入安装文件。请检查文件夹权限和安全软件的拦截记录，或改用默认安装位置。",
                "Cannot write setup files in "+root+". Check folder permissions and security alerts, or use the default location."),ex);
        }
        var undo=new Stack<Action>();
        try {
            var nextData=data;
            if(!external && !existingData) {
                nextData=Path.Combine(root,"data");
                CreatePrivateFolder(nextData);
                undo.Push(delegate { Directory.Delete(nextData,false); });
            }
            var program=Path.Combine(target,"Kude.exe");
            foreach(string location in links) {
                string link=Path.Combine(location,"Kude.lnk");
                undo.Push(RestoreFile(link));
                string prior=Path.Combine(location,"\u534f\u4f5c\u5de5\u4f5c\u53f0.lnk");
                if(!File.Exists(link) && File.Exists(prior)){
                    string old=ShortcutTarget(prior);
                    if(!String.IsNullOrEmpty(old) && Within(legacyRoot,old) && Path.GetFileName(old)=="AgentWorkspace.exe")
                    {
                        undo.Push(RestoreFile(prior));
                        File.Move(prior,link);
                    }
                }
                WriteShortcut(link,program);
            }
            undo.Push(RestoreFile(preference));
            Record(preference,new { root=root, data=external?Field(preference,"data"):nextData });
            undo.Push(RestoreFile(marker));
            Record(marker,new { version=VersionText, healthy=Field(marker,"healthy"), fallback=Field(marker,"fallback") });
            InstalledProgram=program;
            if(registerSystem) {
                undo.Push(RestoreFile(Maintenance));
                Register();
            }
        } catch(Exception error) {
            InstalledProgram=null;
            bool incomplete=false;
            while(undo.Count>0) {
                try { undo.Pop()(); } catch { incomplete=true; }
            }
            if(incomplete)throw new IOException(T("安装中断，未能完全恢复。请检查目录权限后重新运行安装程序。","Rollback incomplete. Check permissions and rerun setup."),error);
            throw;
        }
    }

    // Keep the small maintenance entry outside version folders. It can uninstall
    // Lite even after Node has been removed and preserves the profile for reinstall.
    string Maintenance { get { return Path.Combine(Path.GetDirectoryName(preference),"KudeMaintenance.exe"); } }
    void Register() {
        using(var key=Registry.CurrentUser.CreateSubKey(Registration)) {
            var restore=new Stack<Action>();
            foreach(string field in new[]{"DisplayName","DisplayVersion","DisplayIcon","InstallLocation","UninstallString","NoModify","NoRepair"}){
                var old=key.GetValue(field,null,RegistryValueOptions.DoNotExpandEnvironmentNames);
                var kind=old==null?RegistryValueKind.None:key.GetValueKind(field);
                restore.Push(delegate {
                    if(old==null)key.DeleteValue(field,false);
                    else key.SetValue(field,old,kind);
                });
            }
            try { RegisterIn(key); }
            catch {
                while(restore.Count>0)restore.Pop()();
                throw;
            }
        }
    }
    public void RegisterIn(RegistryKey key) {
        var input=Path.Combine(Path.GetDirectoryName(InstalledProgram),"KudeSetup.exe");
        var temporary=Maintenance+"."+Guid.NewGuid().ToString("N");
        Plain(Maintenance);
        File.Copy(input,temporary);
        if(File.Exists(Maintenance))File.Replace(temporary,Maintenance,null);
        else File.Move(temporary,Maintenance);
        key.SetValue("DisplayName","Kude");
        key.SetValue("DisplayVersion",VersionText);
        key.SetValue("DisplayIcon",InstalledProgram);
        key.SetValue("InstallLocation",Path.GetDirectoryName(Path.GetDirectoryName(InstalledProgram)));
        key.SetValue("UninstallString","\""+Maintenance+"\" --uninstall");
        key.SetValue("NoModify",1);
        key.SetValue("NoRepair",1);
    }

    static bool ValidEntry(string name) {
        return Regex.IsMatch(name,@"^(?:(?:resources|help|skills)\\|Kude(?:Setup)?\.exe$|README(?:\.en)?\.md$|LICENSE$|(?:UI-LICENSES|RUST-NOTICES)\.txt$)") &&
            !name.Contains("..") && name.IndexOfAny(new[]{':','/'})<0;
    }

    // Only inspect Kude's own generated binding files, never external agent settings.
    bool Referenced(string dir) {
        foreach(string location in links) {
            string link=Path.Combine(location,"Kude.lnk");
            if(File.Exists(link) && Within(dir,ShortcutTarget(link)))return true;
        }
        var bindings=Path.Combine(data,"bindings");
        Plain(bindings);
        if(!Directory.Exists(bindings))return false;
        string prefix=Full(dir).Replace('\\','/')+"/";
        foreach(var agent in Directory.GetDirectories(bindings)){
            Plain(agent);
            foreach(var generation in Directory.GetDirectories(agent)){
                Plain(generation);
                var config=Path.Combine(generation,"mcp.json");
                Plain(config);
                if(File.Exists(config) && File.ReadAllText(config).Replace(@"\\","/").IndexOf(prefix,StringComparison.OrdinalIgnoreCase)>=0)
                    return true;
            }
        }
        return false;
    }

    // Inspect every entry first. A locked, untracked or changed file pins the whole build.
    static void InventoryTree(string dir,HashSet<string> expected,List<string> children) {
        foreach(var entry in Directory.EnumerateFileSystemEntries(dir)) {
            if((File.GetAttributes(entry)&FileAttributes.ReparsePoint)!=0)
                throw new IOException("Linked path");
            if(Directory.Exists(entry)){
                if(!expected.Contains(entry))throw new IOException("Unknown directory");
                InventoryTree(entry,expected,children);
                children.Add(entry);
            } else if(!expected.Contains(entry))throw new IOException("Unknown file");
        }
    }

    void PruneBuild(string dir) {
        if(Within(dir,data) || Within(dir,profile) || Referenced(dir))return;
        var receipt=Path.Combine(dir,"kude-install.json");
        Plain(dir); Plain(receipt);
        var names=Json.Deserialize<Dictionary<string,string>>(File.ReadAllText(receipt));
        if(!names.ContainsKey("Kude.exe") || !names.ContainsKey("KudeSetup.exe") ||
            !names.ContainsKey(@"resources\app\package.json"))return;
        var expected=new HashSet<string>(StringComparer.OrdinalIgnoreCase){receipt};
        var files=new List<string>();
        foreach(var item in names) {
            if(!ValidEntry(item.Key))return;
            var file=Full(Path.Combine(dir,item.Key));
            if(!Within(dir,file) || Same(dir,file) || !expected.Add(file))return;
            for(var p=Path.GetDirectoryName(file);!Same(p,dir);p=Path.GetDirectoryName(p))expected.Add(p);
            files.Add(file);
        }
        var folders=new List<string>();
        InventoryTree(dir,expected,folders);
        if(Field(Path.Combine(dir,@"resources\app\package.json"),"version")!=Path.GetFileName(dir))return;
        foreach(var file in files) {
            using(var input=File.Open(file,FileMode.Open,FileAccess.Read,FileShare.None))
            using(var hash=SHA256.Create())
                if(Convert.ToBase64String(hash.ComputeHash(input))!=names[file.Substring(dir.Length+1)])return;
        }
        // Never recursively delete a version directory. Leave anything newly added alone.
        foreach(var file in files)File.Delete(file);
        foreach(var folder in folders)Directory.Delete(folder,false);
        File.Delete(receipt);
        Directory.Delete(dir,false);
    }

    public void PruneVersions() {
        if(external || !existingData || !Same(Field(preference,"root"),previous))return;
        string marker=Path.Combine(previous,"installed.json");
        Plain(previous); Plain(marker); Plain(data);
        if(Field(marker,"version")!=VersionText)return;
        var older=new List<Version>();
        foreach(var dir in Directory.GetDirectories(previous)) {
            string name=Path.GetFileName(dir);
            Version v;
            if(!Version.TryParse(name,out v) || v.Build<0 || v.Revision>=0 || v.ToString()!=name ||
                v>=new Version(VersionText) || name=="0.65.0")continue;
            if((File.GetAttributes(dir)&FileAttributes.ReparsePoint)!=0)continue;
            if(File.Exists(Path.Combine(dir,"kude-install.json")) && File.Exists(Path.Combine(dir,"Kude.exe")))older.Add(v);
        }
        older.Sort((a,b)=>b.CompareTo(a));
        var healthy=Field(marker,"healthy");
        var keep=healthy==VersionText?Field(marker,"fallback"):healthy;
        if(!older.Exists(v=>v.ToString()==keep))keep=older.Count>0?older[0].ToString():null;
        if(healthy!=VersionText)Record(marker,new {version=VersionText,healthy=VersionText,fallback=keep});
        var pairings=Path.Combine(data,"pairings");
        Plain(pairings);
        if(Directory.Exists(pairings))
            foreach(var file in Directory.EnumerateFiles(pairings,"*.json"))
                if(File.GetLastWriteTimeUtc(file)>DateTime.UtcNow.AddHours(-9))return;
        foreach(var v in older){
            if(v.ToString()==keep)continue;
            try { PruneBuild(Path.Combine(previous,v.ToString())); }
            catch(Exception) { /* Best effort. Recheck against the manifest on a later launch. */ }
        }
    }

    public void RemoveInstalledFiles() {
        var marker=Path.Combine(previous,"installed.json");
        Plain(previous); Plain(marker);
        if(!Same(Field(preference,"root"),previous) || Field(marker,"version")!=VersionText)
            throw new IOException(T("安装记录已改变，请重新打开卸载程序。","Installation changed. Reopen the uninstaller."));
        var remove=new List<string>();
        var folders=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach(string dir in Directory.GetDirectories(previous)) {
            if(!Regex.IsMatch(Path.GetFileName(dir),@"^\d+\.\d+\.\d+$"))continue;
            Plain(dir);
            var receipt=Path.Combine(dir,"kude-install.json");
            Plain(receipt);
            if(!File.Exists(receipt)){
                if(Same(dir,Path.Combine(previous,VersionText)))throw new IOException("Missing Kude installation manifest.");
                continue;
            }
            var files=Json.Deserialize<Dictionary<string,string>>(File.ReadAllText(receipt));
            if(!files.ContainsKey("Kude.exe")||!files.ContainsKey("KudeSetup.exe"))throw new IOException("Invalid Kude installation manifest.");
            folders.Add(dir);
            foreach(var entry in files){
                if(!ValidEntry(entry.Key))throw new IOException("Invalid Kude installation path.");
                string file=Full(Path.Combine(dir,entry.Key));
                if(!Within(dir,file)||Within(data,file)||Within(profile,file))throw new IOException("Invalid Kude installation path.");
                for(var parent=Path.GetDirectoryName(file);!Same(parent,dir);parent=Path.GetDirectoryName(parent)){
                    Plain(parent);
                    folders.Add(parent);
                }
                Plain(file);
                if(!File.Exists(file)||Digest(file)!=entry.Value)continue;
                using(File.Open(file,FileMode.Open,FileAccess.Read,FileShare.None)){}
                remove.Add(file);
            }
            remove.Add(receipt);
        }
        foreach(var location in links){
            string link=Path.Combine(location,"Kude.lnk");
            if(File.Exists(link) && Same(ShortcutTarget(link),Path.Combine(previous,VersionText,"Kude.exe")))
                File.Delete(link);
        }
        foreach(var file in remove)File.Delete(file);
        var ordered=new List<string>(folders);
        ordered.Sort((a,b)=>b.Length.CompareTo(a.Length));
        foreach(var dir in ordered)
            if(Directory.Exists(dir)&&Directory.GetFileSystemEntries(dir).Length==0)Directory.Delete(dir);
        File.Delete(marker);
    }

    public void Update(string expected) {
        if(!Same(previous,expected) || !existingData || !File.Exists(Path.Combine(previous,"installed.json")))
            throw new IOException("Installation location changed");
        Install(previous);
    }

    public Window CreateWindow() {
        Window window;
        using(var xaml=App.GetManifestResourceStream("setup.xaml")) window=(Window)XamlReader.Load(xaml);
        using(var png=App.GetManifestResourceStream("setup.png"))
            window.Icon=BitmapFrame.Create(png,BitmapCreateOptions.None,BitmapCacheOption.OnLoad);
        var mark=(Image)window.FindName("Mark");
        mark.Source=window.Icon;
        System.Windows.Media.RenderOptions.SetBitmapScalingMode(mark,System.Windows.Media.BitmapScalingMode.HighQuality);
        var field=(TextBox)window.FindName("Destination");
        var problem=(TextBlock)window.FindName("Problem");
        var browse=(Button)window.FindName("Browse");
        var confirm=(Button)window.FindName("Confirm");
        bool existing=File.Exists(Path.Combine(previous,"installed.json"));
        window.Title=existing?T("更新 Kude","Update Kude"):T("安装 Kude","Install Kude");
        ((TextBlock)window.FindName("Heading")).Text=window.Title;
        ((TextBlock)window.FindName("Version")).Text="v"+VersionText+(Inventory().ContainsKey(@"resources\runtime\system-node")?T(" · 精简版"," · Lite"):"");
        ((Label)window.FindName("Caption")).Content=T("安装位置","Install location");
        ((TextBlock)window.FindName("Hint")).Text=existingData||external
            ? T("本机数据继续保存在 ","Local data stays in ")+data
            : T("本机数据保存在安装目录下的 data 文件夹，更新和卸载时都会保留。",
                "Local data stays in the data folder here, even after updates or uninstall.");
        var locate=(Button)window.FindName("LocateData");
        if(!external && !existingData && Field(preference,"data")!=null){
            var hint=(TextBlock)window.FindName("Hint");
            hint.Text=T("无法访问原数据目录。请重新连接磁盘或选择原数据文件夹。","Reconnect the drive or locate the original data folder.")+" "+data;
            locate.Visibility=Visibility.Visible;
            locate.Content=T("查找原数据文件夹…","Locate data folder…");
            locate.Click+=delegate {
                using(var dialog=new System.Windows.Forms.FolderBrowserDialog()){
                    dialog.ShowNewFolderButton=false;
                    if(dialog.ShowDialog()!=System.Windows.Forms.DialogResult.OK)return;
                    try {
                        LocateData(dialog.SelectedPath);
                        hint.Text=T("继续使用原数据：","Use existing data in ")+data;
                        problem.Visibility=locate.Visibility=Visibility.Collapsed;
                    } catch(Exception ex) {
                        problem.Text=ex.Message;
                        problem.Visibility=Visibility.Visible;
                    }
                }
            };
        }
        ((Button)window.FindName("Cancel")).Content=T("取消","Cancel");
        browse.Content=T("浏览…","Browse…");
        string action=existing?T("更新并打开","Update and open"):T("安装并打开","Install and open");
        confirm.Content=action;
        field.Text=previous;
        if(existing) {
            field.IsReadOnly=true;
            browse.Visibility=Visibility.Collapsed;
            if(Field(Path.Combine(previous,"installed.json"),"version")==VersionText) {
                action=T("修复并打开","Repair and open");
                confirm.Content=action;
                window.Title=((TextBlock)window.FindName("Heading")).Text=T("修复 Kude","Repair Kude");
            }
        }
        if(Inventory().ContainsKey(@"resources\runtime\system-node")){
            string issue=LocalNodeIssue();
            if(issue!=null){
                var notice=(TextBlock)window.FindName("RuntimeNotice");
                notice.Text=issue;
                notice.Visibility=Visibility.Visible;
                confirm.Content=T("获取完整版","Get full installer");
                confirm.Click+=delegate {
#if KUDE_PREVIEW
                    string url="https://github.com/gloamisland/Kude/releases/download/preview-v"+VersionText+"/Kude-"+VersionText+"-win-x64-setup.exe";
#elif KUDE_STABLE
                    string url="https://github.com/gloamisland/Kude/releases/download/v"+VersionText+"/Kude-"+VersionText+"-win-x64-setup.exe";
#else
                    string url="https://github.com/gloamisland/Kude/releases";
#endif
                    try { Process.Start(new ProcessStartInfo(url){UseShellExecute=true}); }
                    catch(System.ComponentModel.Win32Exception) {
                        problem.Text=url;problem.Visibility=Visibility.Visible;
                    }
                };
                field.IsReadOnly=true;
                browse.Visibility=Visibility.Collapsed;
                locate.Visibility=Visibility.Collapsed;
                return window;
            }
        }
        field.TextChanged+=delegate { problem.Visibility=Visibility.Collapsed; };
        browse.Click+=delegate {
            using(var picker=new System.Windows.Forms.FolderBrowserDialog()) {
                picker.Description=T("选择安装位置","Choose an installation folder");
                if(Directory.Exists(field.Text))picker.SelectedPath=field.Text;
                if(picker.ShowDialog()!=System.Windows.Forms.DialogResult.OK)return;
                var path=picker.SelectedPath;
                field.Text=String.Equals(Path.GetFileName(path),"Kude",StringComparison.OrdinalIgnoreCase)||
                    File.Exists(Path.Combine(path,"installed.json"))?path:Path.Combine(path,"Kude");
                field.CaretIndex=field.Text.Length;
            }
        };
        bool busy=false;
        window.Closing+=(o,e)=>{ if(busy)e.Cancel=true; };
        confirm.Click+=async delegate {
            if(busy)return;
            if(registerSystem && !HasWebView()) {
                if(MessageBox.Show(window,T("Kude 需要 Microsoft Edge WebView2 运行时。打开微软下载页？安装后请返回此窗口重试。","Kude needs the Microsoft Edge WebView2 Runtime. Open Microsoft's download page? Return here after installing it."),
                    "Kude",MessageBoxButton.YesNo,MessageBoxImage.Information)==MessageBoxResult.Yes) {
                    try { Process.Start(new ProcessStartInfo("https://developer.microsoft.com/microsoft-edge/webview2/"){UseShellExecute=true}); }
                    catch(System.ComponentModel.Win32Exception) { problem.Text="https://developer.microsoft.com/microsoft-edge/webview2/";problem.Visibility=Visibility.Visible; }
                }
                return;
            }
            var path=field.Text.Trim();
            LastInstallError=null;
            busy=true;
            window.IsEnabled=false;
            confirm.Content=existing?T("正在处理…","Working…"):T("正在安装…","Installing…");
            problem.Visibility=Visibility.Collapsed;
            try {
                await System.Threading.Tasks.Task.Run(()=>Install(path));
                busy=false;
                window.DialogResult=true;
            } catch(Exception ex) {
                busy=false;
                LastInstallError=ex;
                problem.Text=ex is UnauthorizedAccessException
                    ? T("没有访问权限，请检查安装位置、桌面和开始菜单的写入权限。","Check write access to the installation folder, desktop and Start menu.")
                    : ex.Message;
                problem.Visibility=Visibility.Visible;
                window.IsEnabled=true;
                confirm.Content=action;
                field.Focus();field.SelectAll();
            }
        };
        return window;
    }

    [STAThread]
    public static int Main(string[] args) {
        bool first;
        using(var guard=new System.Threading.Mutex(false,@"Local\Kude.Setup."+WindowsIdentity.GetCurrent().User.Value,out first)){
            if(!first){
                if(args.Length==0)MessageBox.Show(T("另一个安装或更新正在进行，请稍后重试。","Another installation is active. Try again later."),"Kude");
                return 1618;
            }
            return Run(args);
        }
    }
    static int Run(string[] args) {
        bool quiet=args.Length>0;
        try {
            SetCurrentProcessExplicitAppUserModelID("app.kude.setup");
            var app=new Setup(AppDomain.CurrentDomain.BaseDirectory,UserFolder(Environment.SpecialFolder.LocalApplicationData),
                UserFolder(Environment.SpecialFolder.UserProfile),UserFolder(Environment.SpecialFolder.DesktopDirectory),
                UserFolder(Environment.SpecialFolder.Programs),Environment.GetEnvironmentVariable("TANDEM_HOME"));
            if(args.Length==1 && args[0]=="--uninstall" && Same(App.Location,app.Maintenance)){
                quiet=false;
                if(MessageBox.Show(T("卸载 Kude？项目、消息和附件将保留。请先从托盘退出 Kude。",
                    "Uninstall Kude? Projects, messages and attachments will be kept. Quit Kude from the tray first."),
                    "Kude",MessageBoxButton.OKCancel,MessageBoxImage.Question,MessageBoxResult.Cancel)!=MessageBoxResult.OK)return 0;
                app.RemoveInstalledFiles();
                Registry.CurrentUser.DeleteSubKey(Registration,false);
                return 0;
            }
            if(args.Length==1 && args[0]=="--prune" && Same(App.Location,Path.Combine(app.previous,VersionText,"KudeSetup.exe"))){
                app.PruneVersions();
                return 0;
            }
            app.registerSystem=true;
            if(quiet) {
                if(args.Length!=2)return 2;
                if(args[0]=="--update-root")app.Update(args[1]);
                else if(args[0]=="--install-dir")app.Install(args[1]);
                else return 2;
                return 0;
            }
            if(app.CreateWindow().ShowDialog()!=true)return 0;
            var oldEndpoint=Path.Combine(app.data,"endpoint.json");
            if(File.Exists(oldEndpoint) && !File.Exists(Path.Combine(app.data,"desktop-owner.json"))) {
                var record=Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(oldEndpoint));
                if(record.ContainsKey("pid")){
                    try {
                        using(var process=Process.GetProcessById(Convert.ToInt32(record["pid"])))
                            if(Regex.IsMatch(process.ProcessName,"^(Tandem|AgentWorkspace|Kude)$",RegexOptions.IgnoreCase)){
                                MessageBox.Show(T("请退出旧版后从快捷方式打开 Kude。","Exit the legacy app before opening Kude from its shortcut."),"Kude");
                                return 0;
                            }
                    } catch(ArgumentException) {}
                }
            }
            Process.Start(new ProcessStartInfo(app.InstalledProgram){WorkingDirectory=Path.GetDirectoryName(app.InstalledProgram)});
            return 0;
        } catch(Exception ex) {
            if(!quiet)MessageBox.Show(ex.Message,"Kude",MessageBoxButton.OK,MessageBoxImage.Error);
            return 1;
        }
    }
}
