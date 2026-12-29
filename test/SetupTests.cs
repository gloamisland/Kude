using System;
using Microsoft.Win32;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

class SetupTests {
    static string sandbox;
    static string version = typeof(Setup).Assembly.GetName().Version.ToString(3);
    static void Check(bool ok,string issue){if(!ok)throw new Exception(issue);}
    static void Reject(Action action) {
        try { action(); } catch(IOException){return;}
        throw new Exception("Unsafe installation accepted");
    }
    static Setup New(string id,string source=null) {
        var root=Path.Combine(sandbox,id);
        foreach(var name in new[]{"local","home","desktop","menu"})Directory.CreateDirectory(Path.Combine(root,name));
        return new Setup(source??AppDomain.CurrentDomain.BaseDirectory,Path.Combine(root,"local"),Path.Combine(root,"home"),
            Path.Combine(root,"desktop"),Path.Combine(root,"menu"),null);
    }
    static void Snapshot(Window window,string path) {
        var content=(FrameworkElement)window.Content;
        var visual=new DrawingVisual();
        double w=content.ActualWidth, h=content.ActualHeight;
        using(var dc=visual.RenderOpen()){
            dc.DrawRectangle(Brushes.White,null,new Rect(0,0,w+56,h+46));
            dc.DrawRectangle(new VisualBrush(content),null,new Rect(28,24,w,h));
        }
        var image=new RenderTargetBitmap((int)(w+56)*2,(int)(h+46)*2,192,192,PixelFormats.Pbgra32);
        image.Render(visual);
        var enc=new PngBitmapEncoder();
        enc.Frames.Add(BitmapFrame.Create(image));
        using(var output=File.Create(path))enc.Save(output);
    }
    static void Dialog(Setup setup,string initial,string selection,string rejectFirst=null) {
        var w=setup.CreateWindow();
        Check(w.Icon!=null,"Missing app icon");
        w.Opacity=0;
        w.ShowActivated=false;
        w.ShowInTaskbar=false;
        string error=null;
        var timer=new DispatcherTimer{Interval=TimeSpan.FromMilliseconds(100)};
        timer.Tick+=delegate {
            var problem=(TextBlock)w.FindName("Problem");
            if(problem.IsVisible && rejectFirst!=null) {
                Check(setup.LastInstallError!=null,"Missing failure");
                rejectFirst=null;
                var field=(TextBox)w.FindName("Destination");
                field.Text=selection;
                Check(!problem.IsVisible,"Error persisted after changing location");
                ((Button)w.FindName("Confirm")).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            } else if(problem.IsVisible){error=problem.Text;w.Close();}
        };
        w.ContentRendered+=delegate {
            var field=(TextBox)w.FindName("Destination");
            Check(String.Equals(Path.GetFullPath(field.Text),Path.GetFullPath(initial),StringComparison.OrdinalIgnoreCase),"Wrong remembered location");
            if(selection==null){ w.Close();return; }
            field.Text=rejectFirst??selection;
            Check(w.FindName("MoveData")==null && w.FindName("DataPath")==null,"Unexpected data controls");
            var button=(Button)w.FindName("Confirm");
            button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        };
        timer.Start();
        bool? result=w.ShowDialog();
        timer.Stop();
        Check(rejectFirst==null,"Expected the first selection to fail");
        if(setup.LastInstallError!=null)throw new Exception(setup.LastInstallError.ToString());
        Check(error==null && (result==true)==(selection!=null),error??"Incorrect dialog outcome");
    }
    [STAThread]
    static void Main(string[] args) {
        try { Run(args); }
        catch(Exception error) {
            Console.Error.WriteLine(error.GetType().Name+" "+error.Message);
            Console.Error.WriteLine(error.StackTrace);
            Environment.ExitCode=1;
        }
    }
    static string History(string root,string v) {
        var folder=Path.Combine(root,v);
        Directory.CreateDirectory(Path.Combine(folder,@"resources\app"));
        var rows=new System.Collections.Generic.Dictionary<string,string>();
        foreach(string item in new[]{"Kude.exe","KudeSetup.exe",@"resources\app\package.json"}){
            string path=Path.Combine(folder,item);
            File.WriteAllText(path,"{\"version\":\""+v+"\"}");
            using(var hash=System.Security.Cryptography.SHA256.Create())
                rows.Add(item,Convert.ToBase64String(hash.ComputeHash(File.ReadAllBytes(path))));
        }
        var json=new System.Web.Script.Serialization.JavaScriptSerializer();
        File.WriteAllText(Path.Combine(folder,"kude-install.json"),json.Serialize(rows));
        return folder;
    }

    static void HistoryChecks(string root) {
        string prior=History(root,"0.9.10"), stale=History(root,"0.9.9");
        string held=History(root,"0.9.8"), changed=History(root,"0.9.7");
        string extra=History(root,"0.9.6"), pinned=History(root,"0.9.5");
        string future=History(root,"99.0.0");
        File.AppendAllText(Path.Combine(changed,"Kude.exe"),"edit");
        File.WriteAllText(Path.Combine(extra,"notes.txt"),"mine");
        string binding=Path.Combine(root,@"data\bindings\agent\generation");
        Directory.CreateDirectory(binding);
        var config=Path.Combine(binding,"mcp.json");
        File.WriteAllText(config,pinned.Replace('\\','/')+"/resources/app/gateway/bridge.mjs");
        var app=New("new");
        using(var lease=File.Open(Path.Combine(held,"Kude.exe"),FileMode.Open,FileAccess.Read,FileShare.None))
            app.PruneVersions();
        Check(!Directory.Exists(stale),"Old version was not collected");
        foreach(var keep in new[]{prior,held,changed,extra,pinned,future,Path.Combine(root,version)})
            Check(File.Exists(Path.Combine(keep,"Kude.exe")),"Removed protected build: "+keep);
        File.Delete(config);
        app.PruneVersions();
        Check(!Directory.Exists(held)&&!Directory.Exists(pinned),"Deferred cleanup failed");
        Check(File.ReadAllText(Path.Combine(extra,"notes.txt"))=="mine","Personal file removed");
    }

    static void Run(string[] args) {
        sandbox=Path.GetFullPath(args[0]);
        var root=Path.Combine(sandbox,"new","local","Programs","Kude");
        var selected=Path.Combine(sandbox,"自选 目录","Kude");
        var alias=Path.Combine(sandbox,"new","home",".tandem");
        Dialog(New("new"),root,null);
        Check(!Directory.Exists(root)&&!Directory.Exists(alias),"Cancel wrote application data");
        Check(((TextBlock)New("new").CreateWindow().FindName("Hint")).Text.Contains("data"),"Missing data location hint");
        var path=Environment.GetEnvironmentVariable("PATH");
        var badge=((TextBlock)New("new").CreateWindow().FindName("Version")).Text;
        if(badge.Contains("Lite")||badge.Contains("精简")){
            try {
                Environment.SetEnvironmentVariable("PATH",null);
                var missing=New("new").CreateWindow();
                Check(((TextBlock)missing.FindName("RuntimeNotice")).Text.Contains("PATH"),"Missing PATH guidance");
                Check(((TextBox)missing.FindName("Destination")).IsReadOnly,"Runtime failure offered path edit");
                Check(System.Text.RegularExpressions.Regex.IsMatch(((Button)missing.FindName("Confirm")).Content.ToString(),"完整版|full installer"),"Missing full edition option");
                Reject(()=>New("new").Install(selected));
                Check(!Directory.Exists(selected),"Missing runtime created installation");
            } finally {Environment.SetEnvironmentVariable("PATH",path);}
        }
        Dialog(New("new"),root,selected);
        Dialog(New("new"),selected,null);
        Check(File.Exists(Path.Combine(selected,version,"Kude.exe")),"Missing installed app");
        Check(File.Exists(Path.Combine(sandbox,"new","desktop","Kude.lnk")),"Missing desktop link");
        Check(File.Exists(Path.Combine(sandbox,"new","menu","Kude.lnk")),"Missing menu link");
        foreach(var dir in new[]{"desktop","menu"})
            Check(Setup.ShortcutTarget(Path.Combine(sandbox,"new",dir,"Kude.lnk"))==Path.Combine(selected,version,"Kude.exe"),"Wrong Unicode shortcut target");
        var payload=Path.Combine(selected,"data","keep.txt");
        Check(!Directory.Exists(alias) && Directory.Exists(Path.GetDirectoryName(payload)),"Wrong profile location");
        File.WriteAllText(payload,"persist");
        var update=New("new");
        update.Update(selected);
        var keyName=@"Software\Kude.SetupTest."+Guid.NewGuid().ToString("N");
        try {
            using(var key=Registry.CurrentUser.CreateSubKey(keyName,RegistryKeyPermissionCheck.ReadWriteSubTree,RegistryOptions.Volatile)){
                update.RegisterIn(key);
                var helper=Path.Combine(sandbox,"new","local","Kude","KudeMaintenance.exe");
                Check(File.Exists(helper),"Missing maintenance executable");
                Check((string)key.GetValue("DisplayVersion")==version,"Wrong uninstall version");
                Check((string)key.GetValue("UninstallString")=="\""+helper+"\" --uninstall","Wrong uninstall command: "+key.GetValue("UninstallString")+" expected "+helper);
                Check((string)key.GetValue("InstallLocation")==selected,"Wrong registered installation folder");
            }
        } finally { Registry.CurrentUser.DeleteSubKey(keyName,false); }
        Check(File.ReadAllText(payload)=="persist","Update touched profile");
        Reject(()=>New("new").Update(root));
        Reject(()=>New("new").Install(sandbox));
        var download=AppDomain.CurrentDomain.BaseDirectory;
        if(typeof(Setup).Assembly.GetManifestResourceInfo("payload.zip")!=null) {
            var installer=typeof(Setup).Assembly.Location;
            string adjacent=Path.Combine(download,"Other");
            New("child").Install(adjacent);
            Check(File.Exists(Path.Combine(adjacent,version,"Kude.exe")),"Child installation failed");
            // Run the same installer in a folder containing only its own file.
            var own=Path.Combine(sandbox,"Software","Kude");
            Directory.CreateDirectory(own);
            var original=Path.Combine(own,Path.GetFileName(installer));
            File.Copy(installer,original);
            var same=New("same",own);
            var blocked=Path.Combine(sandbox,"Software","Blocked");
            Directory.CreateDirectory(blocked);
            var acl=Directory.GetAccessControl(blocked);
            var denied=Directory.GetAccessControl(blocked);
            denied.AddAccessRule(new System.Security.AccessControl.FileSystemAccessRule(
                System.Security.Principal.WindowsIdentity.GetCurrent().User,
                System.Security.AccessControl.FileSystemRights.CreateDirectories,
                System.Security.AccessControl.AccessControlType.Deny));
            Directory.SetAccessControl(blocked,denied);
            try {
                Dialog(same,Path.Combine(sandbox,"same","local","Programs","Kude"),own,blocked);
                Check(!File.Exists(Path.Combine(blocked,"installed.json")),"Unexpected blocked install");
            } finally { Directory.SetAccessControl(blocked,acl); }
            New("same",own).Update(own);
            New("same",own).RemoveInstalledFiles();
            Check(File.Exists(original) && Directory.Exists(Path.Combine(own,"data")),"Uninstall removed the download or data");
        } else Reject(()=>New("new").Install(download));
        Reject(()=>New("new").Install(@"..\bad"));
        var installed=Path.Combine(selected,version,"Kude.exe");
        Reject(()=>New("new").Install(Path.Combine(sandbox,"unexpected-move")));
        File.Delete(installed);
        New("new").Install(selected);
        Check(File.Exists(installed) && File.ReadAllText(payload)=="persist","Missing executable was not repaired");
        var failure=New("failure");
        var failedRoot=Path.Combine(sandbox,"retry-root");
        var menu=Path.Combine(sandbox,"failure","menu");
        Directory.Delete(menu);
        File.WriteAllText(menu,"blocked");
        bool failed=false;
        try { failure.Install(failedRoot); } catch(Exception){failed=true;}
        Check(failed && !Directory.Exists(Path.Combine(failedRoot,"data")) &&
            !File.Exists(Path.Combine(sandbox,"failure","desktop","Kude.lnk")),"Partial install not restored");
        File.Delete(menu);
        Directory.CreateDirectory(menu);
        failure.Install(failedRoot);
        Directory.Move(Path.Combine(failedRoot,"data"),Path.Combine(failedRoot,"backup"));
        Reject(()=>New("failure").Install(failedRoot));
        var recovery=New("failure");
        Check(((Button)recovery.CreateWindow().FindName("LocateData")).Visibility==Visibility.Visible,"Missing recovery option");
        Reject(()=>recovery.LocateData(sandbox));
        var backup=Path.Combine(failedRoot,"backup");
        File.WriteAllText(Path.Combine(backup,"workspace.sqlite"),"fixture");
        recovery.LocateData(backup);
        recovery.Install(failedRoot);
        Check(((TextBlock)New("failure").CreateWindow().FindName("Hint")).Text.Contains(backup),"Recovery not persisted");
        Directory.Move(backup,backup+"-offline");
        New("failure").RemoveInstalledFiles();
        Check(!File.Exists(Path.Combine(failedRoot,version,"Kude.exe")),"Missing profile blocked uninstall");
        HistoryChecks(selected);
        var receipt=Path.Combine(selected,version,"kude-install.json");
        var inventory=File.ReadAllText(receipt);
        var unknown=Path.Combine(selected,version,"personal.txt");
        File.WriteAllText(unknown,"keep");
        File.WriteAllText(receipt,inventory.Replace("Kude.exe",@"resources\\..\\..\\data\\keep.txt"));
        Reject(()=>New("new").RemoveInstalledFiles());
        Check(File.Exists(installed),"Partial uninstall after bad receipt");
        File.WriteAllText(receipt,inventory);
        using(var locked=File.Open(installed,FileMode.Open,FileAccess.Read,FileShare.None))
            Reject(()=>New("new").RemoveInstalledFiles());
        Check(File.Exists(installed)&&File.Exists(receipt),"Removed running program");
        New("new").RemoveInstalledFiles();
        Check(File.ReadAllText(payload)=="persist" && File.ReadAllText(unknown)=="keep","Deleted user data");
        Check(!File.Exists(installed)&&!File.Exists(Path.Combine(sandbox,"new","desktop","Kude.lnk")),"Uninstall failed");
        File.Delete(unknown);
        Directory.Delete(Path.GetDirectoryName(unknown));
        New("new").Install(selected);
        Check(File.Exists(installed)&&File.ReadAllText(payload)=="persist","Reinstall lost data");

        var old=Path.Combine(sandbox,"old","home",".tandem");
        Directory.CreateDirectory(Path.Combine(old,"pairings"));
        Check(((TextBlock)New("old").CreateWindow().FindName("Hint")).Text.Contains(old),"Missing existing profile path");
        var fact=Path.Combine(old,"pairings","test.json");
        File.WriteAllText(fact,"existing");
        var upgrade=Path.Combine(sandbox,"old","local","Programs","Kude");
        using(var held=File.Open(Path.Combine(old,"desktop.lock"),FileMode.Create,FileAccess.Write,FileShare.None)){
            New("old").Install(upgrade);
            Check(!Directory.Exists(Path.Combine(upgrade,"data")),"Running app moved");
        }
        if(args.Length>1){
            var preview=New("old").CreateWindow();
            preview.Opacity=0;
            preview.ShowInTaskbar=false;
            preview.ShowActivated=false;
            preview.ContentRendered+=delegate {
                ((TextBox)preview.FindName("Destination")).Text=@"D:\Apps\Kude";
                preview.UpdateLayout();
                Snapshot(preview,args[1]);
                preview.Close();
            };
            preview.ShowDialog();
        }
        New("old").Update(upgrade);
        Check(File.ReadAllText(fact)=="existing","Lost old pairing");
        Check(!Directory.Exists(Path.Combine(upgrade,"data")),"Duplicate profile");
        Console.WriteLine("Setup OK: WPF, cancel, custom path, shortcuts, data, update, isolated registry entry, guarded removal and reinstall, existing profile preserved");
    }
}
