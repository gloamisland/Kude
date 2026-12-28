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

    readonly string source, previous, profile, data, preference, legacyRoot;
    readonly bool external, existingData;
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
        if(!external && Field(preference,"data")!=null && !existingData)
            throw new IOException(T("找不到原数据目录，请检查磁盘和路径。","Original data folder unavailable. Check its path and drive."));
    }

    static void CheckLocalNode() {
        foreach(var item in (Environment.GetEnvironmentVariable("PATH")??"").Split(';')){
            var dir=item.Trim('"');
            if(!Regex.IsMatch(dir,@"^[a-zA-Z]:[\\/]"))continue;
            try {
                var node=Path.Combine(dir,"node.exe");
                if(File.Exists(node) && FileVersionInfo.GetVersionInfo(node).FileMajorPart>=24)return;
            } catch(IOException) {} catch(UnauthorizedAccessException) {} catch(ArgumentException) {}
        }
        throw new IOException(T("精简版需要 Node.js 24 或更高版本。请将它加入 PATH 后重试，或下载完整版。",
            "Kude Lite requires Node.js 24 or later on PATH. Install Node.js or use the full installer."));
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
            bool created=false;
            try {
                if(!exists){Directory.CreateDirectory(staging);created=true;}
                foreach(var entry in files) {
                    string path=Path.Combine(staging,entry.Key);
                    if(!exists){
                        Directory.CreateDirectory(Path.GetDirectoryName(path));
                        if(archive==null)File.Copy(Path.Combine(source,entry.Key),path);
                        else {
                            // Only materialize files from the build manifest, never archive-supplied paths.
                            var file=archive.GetEntry(prefix+entry.Key.Replace('\\','/'));
                            if(file==null)throw new IOException(T("安装包不完整。","Incomplete installation package."));
                            using(var input=file.Open())
                            using(var output=new FileStream(path,FileMode.CreateNew,FileAccess.Write))
                                input.CopyTo(output);
                        }
                    }
                    if(Digest(path)!=entry.Value)
                        throw new IOException(T("安装包不完整或同版本内容不同。","Incomplete package or different build already installed."));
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

    public void Install(string path) {
        if(!Regex.IsMatch(path,@"^[a-zA-Z]:\\[^\\]") || Regex.IsMatch(path.Substring(2),@"[:*?""<>|%]|[ .](\\|$)"))
            throw new IOException(T("请输入完整的本地文件夹路径。","Enter a full local folder path."));
        var root=Full(path);
        var drive=new DriveInfo(root.Substring(0,1));
        if(!drive.IsReady || drive.DriveType!=DriveType.Fixed)
            throw new IOException(T("请选择本机固定磁盘上的文件夹。","Choose a folder on a local fixed drive."));
        if(!Standalone && Within(source,root))
            throw new IOException(T("请在便携版目录之外安装。","Choose a folder outside the portable copy."));
        if(Within(profile,root) || Within(data,root))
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
        var nextData=data;
        if(!external && !existingData) {
            nextData=Path.Combine(root,"data");
            CreatePrivateFolder(nextData);
        }
        var program=Path.Combine(target,"Kude.exe");
        foreach(string location in links) {
            string link=Path.Combine(location,"Kude.lnk");
            string prior=Path.Combine(location,"\u534f\u4f5c\u5de5\u4f5c\u53f0.lnk");
            if(!File.Exists(link) && File.Exists(prior)){
                string old=ShortcutTarget(prior);
                if(!String.IsNullOrEmpty(old) && Within(legacyRoot,old) && Path.GetFileName(old)=="AgentWorkspace.exe")
                    File.Move(prior,link);
            }
            WriteShortcut(link,program);
        }
        Record(preference,new { root=root, data=external?Field(preference,"data"):nextData });
        Record(marker,new { version=VersionText });
        InstalledProgram=program;
    }

    // Keep the small maintenance entry outside version folders. It can uninstall
    // Lite even after Node has been removed and preserves the profile for reinstall.
    string Maintenance { get { return Path.Combine(Path.GetDirectoryName(preference),"KudeMaintenance.exe"); } }
    void Register() {
        using(var key=Registry.CurrentUser.CreateSubKey(Registration)) RegisterIn(key);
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
                if(!Regex.IsMatch(entry.Key,@"^(?:(?:resources|help|skills)\\|Kude(?:Setup)?\.exe$|README(?:\.en)?\.md$|LICENSE$|(?:UI-LICENSES|RUST-NOTICES)\.txt$)") ||
                    entry.Key.Contains("..") || entry.Key.IndexOfAny(new[]{':','/'})>=0)
                    throw new IOException("Invalid Kude installation path.");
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
        ((Button)window.FindName("Cancel")).Content=T("取消","Cancel");
        browse.Content=T("浏览…","Browse…");
        string action=existing?T("更新并打开","Update and open"):T("安装并打开","Install and open");
        confirm.Content=action;
        field.Text=previous;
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
            var path=field.Text.Trim();
            LastInstallError=null;
            busy=true;
            window.IsEnabled=false;
            confirm.Content=T("正在安装…","Installing…");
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
            if(quiet) {
                if(args.Length!=2)return 2;
                if(args[0]=="--update-root")app.Update(args[1]);
                else if(args[0]=="--install-dir")app.Install(args[1]);
                else return 2;
                app.Register();
                return 0;
            }
            if(app.CreateWindow().ShowDialog()!=true)return 0;
            app.Register();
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
