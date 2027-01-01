#define UNICODE
#define NOMINMAX
#include <windows.h>
#include <commctrl.h>
#include <gdiplus.h>
#include <cmath>
#include <string>
#pragma comment(lib,"gdiplus.lib")
#pragma comment(lib,"user32.lib")
#pragma comment(lib,"gdi32.lib")
#pragma comment(lib,"comctl32.lib")

// Visual layer only. NSIS keeps its original controls, events and installer state.
namespace {
using namespace Gdiplus;
constexpr int width=464, gutter=26, bodyWidth=width-2*gutter;
// Dark surface, elevated, ink, secondary and solid from src-tauri/island/theme.css.
constexpr DWORD bg=0xff1d1d1f, field=0xff27272a, ink=0xfff0f0f1, muted=0xffbbbbbf, accent=0xffededee;
enum Page { Install, Update, Remove, Finished, Removed, Busy, Failed };
enum Role { Window, Panel, Main, Cancel, Browse, Check, Close, Progress, Input, Error, Folder };
Page mode;
HWND host, closeButton, edit, progress, finishClose, dataChoice;
HFONT inputFont;
HBRUSH inputBrush;
HICON icon;
ULONG_PTR token;
float scale;
int height;
std::wstring title,subtitle,detail;
int px(float x){return int(std::round(x*scale));}
std::wstring text(HWND h){
  wchar_t b[2048]={}; GetWindowTextW(h,b,2048); return b;
}
void place(HWND h,int x,int y,int w,int size){
  SetWindowPos(h,HWND_TOP,px(x),px(y),px(w),px(size),SWP_NOACTIVATE);
}
void box(Graphics& g,float x,float y,float w,float h,float r,DWORD fill,DWORD edge=0){
  GraphicsPath p;
  float d=2*r;
  p.AddArc(x,y,d,d,180,90);p.AddArc(x+w-d,y,d,d,270,90);
  p.AddArc(x+w-d,y+h-d,d,d,0,90);p.AddArc(x,y+h-d,d,d,90,90);p.CloseFigure();
  SolidBrush b(fill);g.FillPath(&b,&p);
  if(edge){Pen pen(edge,1);g.DrawPath(&pen,&p);}
}
void label(Graphics& g,const std::wstring& s,int x,int y,int w,int h,int size,DWORD color,bool bold=false,bool center=false){
  Font font(L"Microsoft YaHei UI",float(size),bold?FontStyleBold:FontStyleRegular,UnitPixel);
  StringFormat fmt;
  fmt.SetAlignment(center?StringAlignmentCenter:StringAlignmentNear);
  fmt.SetLineAlignment(StringAlignmentCenter);
  fmt.SetTrimming(StringTrimmingEllipsisCharacter);
  fmt.SetFormatFlags(StringFormatFlagsNoWrap);
  SolidBrush b(color);
  g.DrawString(s.c_str(),-1,&font,RectF(float(x),float(y),float(w),float(h)),&fmt,&b);
}
// One left edge for the header, body and primary action.
constexpr int panelTop=84, actionY=208, formHeight=270;
bool compact(){return mode==Busy&&detail.empty();}
bool keepingData(){return mode==Busy&&detail.size()>2&&detail[1]==L':';}
bool clearing(){return mode==Remove&&dataChoice&&SendMessage(dataChoice,BM_GETCHECK,0,0)==BST_CHECKED;}
bool optionPanel(){return mode==Remove||mode==Removed;}
void header(Graphics& g){
  label(g,title,gutter+49,19,width-133,27,17,ink,true);
  label(g,subtitle,gutter+49,46,width-107,20,12,muted);
}
void content(Graphics& g){
  if(keepingData()){
    box(g,gutter,1,bodyWidth,100,9,field);
    label(g,L"本机数据",gutter+13,10,bodyWidth-26,22,13,ink,true);
    HDC dc=g.GetHDC();
    int saved=SaveDC(dc);
    SelectObject(dc,inputFont);
    SetTextColor(dc,RGB(187,187,191));
    SetBkMode(dc,TRANSPARENT);
    RECT r{px(gutter+15),px(51),px(width-gutter-20),px(72)};
    DrawTextW(dc,detail.c_str(),-1,&r,DT_SINGLELINE|DT_VCENTER|DT_NOPREFIX|DT_PATH_ELLIPSIS|DT_END_ELLIPSIS);
    RestoreDC(dc,saved);
    g.ReleaseHDC(dc);
    return;
  }
  if(mode==Busy||mode==Finished||(optionPanel()&&!edit))return;
  if(mode==Failed){
    Font font(L"Microsoft YaHei UI",13,FontStyleRegular,UnitPixel);
    StringFormat fmt;
    fmt.SetTrimming(StringTrimmingEllipsisCharacter);
    SolidBrush textBrush(0xffffb5ab);
    g.DrawString(detail.c_str(),-1,&font,RectF(gutter,0,bodyWidth,112),&fmt,&textBrush);
    return;
  }
  if(optionPanel()){
    const bool choice=mode==Remove&&dataChoice;
    const bool erase=clearing();
    box(g,gutter,1,bodyWidth,100,9,field);
    int x=gutter+(choice?36:13);
    if(!choice)label(g,L"本机数据",x,10,bodyWidth-26,22,13,ink,true);
    std::wstring description=choice
      ? (erase?L"将永久删除以下文件夹中的全部内容。":L"默认保留此文件夹中的项目、消息和附件。")
      : detail;
    if(!description.empty())
      label(g,description,x,35,width-gutter-x-8,21,12,erase?0xfff5a59f:muted);
    return;
  }
  label(g,L"安装位置",gutter-1,0,bodyWidth,20,13,ink,true);
  if(mode==Install)box(g,gutter,27,bodyWidth,38,7,field,GetFocus()==edit?accent:0xff414145);
}
void draw(HWND h,HDC dc,Role role){
  RECT rect; GetClientRect(h,&rect);
  int w=int(std::round(rect.right/scale)),ht=int(std::round(rect.bottom/scale));
  if(role==Panel){
    int saved=SaveDC(dc);
    for(int id:{IDOK,IDCANCEL}){
      HWND b=GetDlgItem(host,id);
      if(IsWindowVisible(b)){
        RECT bounds;GetWindowRect(b,&bounds);
        MapWindowPoints(nullptr,h,reinterpret_cast<POINT*>(&bounds),2);
        ExcludeClipRect(dc,bounds.left,bounds.top,bounds.right,bounds.bottom);
      }
    }
    auto brush=CreateSolidBrush(RGB(29,29,31));
    FillRect(dc,&rect,brush);DeleteObject(brush);RestoreDC(dc,saved);
  }
  Graphics g(dc);g.SetSmoothingMode(SmoothingModeAntiAlias);
  g.SetTextRenderingHint(TextRenderingHintClearTypeGridFit);
  g.ScaleTransform(scale,scale);
  if(role==Panel){
    content(g);return;
  }
  g.Clear(Color(role==Browse||role==Folder||(role==Check&&mode==Remove)?field:bg));
  if(role==Window){
    header(g);
    if(icon){
      HDC out=g.GetHDC(); DrawIconEx(out,px(gutter),px(24),icon,px(38),px(38),0,nullptr,DI_NORMAL);g.ReleaseHDC(out);
    }
    return;
  }

  if(role==Progress){
    int maxPos=int(SendMessage(h,PBM_GETRANGE,FALSE,0));
    int pos=int(SendMessage(h,PBM_GETPOS,0,0));
    box(g,0,1,w,6,3,0xff414145);
    if(maxPos>0&&pos>0)box(g,0,1,6+(w-6)*float(pos)/maxPos,6,3,accent);
    return;
  }
  if(role==Error){auto msg=text(h); label(g,msg.empty()?detail:msg,0,0,w,ht,12,msg.empty()?muted:0xffffa8a3,false,false);return;}
  int state=int(SendMessage(h,BM_GETSTATE,0,0));
  bool hover=GetProp(h,L"KudeHover")!=nullptr,down=state&BST_PUSHED;
  bool focus=GetFocus()==h && !(SendMessage(h,WM_QUERYUISTATE,0,0)&UISF_HIDEFOCUS);
  if(role==Close){
    if(hover)box(g,1,1,w-2,ht-2,6,0xff414145);
    Pen p(hover?ink:0xffbbbbbf,1.35f);g.DrawLine(&p,10,10,20,20);g.DrawLine(&p,10,20,20,10);return;
  }
  if(role==Check){
    bool on=SendMessage(h,BM_GETCHECK,0,0)==BST_CHECKED;
    box(g,1,10,15,15,3,on?accent:field,focus||hover?ink:on?accent:0xff68686e);
    if(on){Pen p(bg,1.6f);g.DrawLine(&p,4,17,7,20);g.DrawLine(&p,7,20,13,14);}
    label(g,text(h),22,0,w-22,ht,13,focus||hover||mode==Remove?ink:0xffd9d9da,mode==Remove);return;
  }
  bool primary=role==Main;
  DWORD fill=primary?(down?0xffceced0:hover?0xffffffff:accent):
    (role==Browse||role==Folder)?(hover?0xff505054:0xff39393c):hover?0xff323235:bg;
  if(primary&&clearing())fill=down?0xffefa39e:hover?0xffffcac6:0xfff8b4ae;
  box(g,1,1,w-2,ht-2,7,fill,focus?ink:0);
  label(g,role==Cancel?L"取消":role==Browse?L"更改…":text(h),0,down?1:0,w,ht,13,primary?0xff171719:ink,primary,true);
}
LRESULT CALLBACK paint(HWND h,UINT m,WPARAM wp,LPARAM lp,UINT_PTR id,DWORD_PTR data){
  Role role=Role(data);
  if(m==WM_NCDESTROY){
    RemoveProp(h,L"KudeHover");RemoveWindowSubclass(h,paint,id);
    auto result=DefSubclassProc(h,m,wp,lp);
    if(role==Window){DeleteObject(inputFont);DeleteObject(inputBrush);DestroyIcon(icon);GdiplusShutdown(token);}
    return result;
  }
  // NSIS disables IDCANCEL on its final page. Route Esc to the same
  // no-launch path as the caption close button, even inside nsDialogs.
  if(mode==Finished&&finishClose){
    if(m==WM_GETDLGCODE&&wp==VK_ESCAPE)
      return DefSubclassProc(h,m,wp,lp)|DLGC_WANTMESSAGE;
    if(m==WM_KEYDOWN&&wp==VK_ESCAPE){
      PostMessage(host,WM_CLOSE,0,0);
      return 0;
    }
  }
  if(role==Input){
    if((m==WM_PAINT||m==WM_PRINTCLIENT) && (GetFocus()!=h||m==WM_PRINTCLIENT)){
      PAINTSTRUCT ps={};HDC dc=m==WM_PAINT?BeginPaint(h,&ps):HDC(wp);
      RECT r;GetClientRect(h,&r);int saved=SaveDC(dc);FillRect(dc,&r,inputBrush);
      SelectObject(dc,inputFont);SetTextColor(dc,optionPanel()?RGB(187,187,191):RGB(240,240,241));SetBkMode(dc,TRANSPARENT);
      r.right-=px(6);
      DrawTextW(dc,text(h).c_str(),-1,&r,DT_SINGLELINE|DT_VCENTER|DT_NOPREFIX|DT_PATH_ELLIPSIS|DT_END_ELLIPSIS);
      RestoreDC(dc,saved);if(m==WM_PAINT)EndPaint(h,&ps);return 0;
    }
    auto res=DefSubclassProc(h,m,wp,lp);
    if(m==WM_SETFOCUS||m==WM_KILLFOCUS){InvalidateRect(GetParent(h),nullptr,FALSE);InvalidateRect(h,nullptr,FALSE);}
    return res;
  }
  if(role==Panel && (m==WM_CTLCOLOREDIT||m==WM_CTLCOLORSTATIC)&&HWND(lp)==edit){
    SetBkColor(HDC(wp),(mode==Install||optionPanel())?RGB(39,39,42):RGB(29,29,31));SetTextColor(HDC(wp),RGB(235,236,242));return LRESULT(inputBrush);
  }
  if(role==Window){
    // X, Alt+F4 and the dialog's Escape command must finish without launching.
    if(mode==Finished&&finishClose&&IsWindow(finishClose)&&
       (m==WM_CLOSE||(m==WM_COMMAND&&LOWORD(wp)==IDCANCEL))){
      PostMessage(finishClose,BM_CLICK,0,0);
      return 0;
    }
    if(m==WM_NCHITTEST){
      auto r=DefSubclassProc(h,m,wp,lp);
      POINT pt={short(LOWORD(lp)),short(HIWORD(lp))}; ScreenToClient(h,&pt);
      if(r==HTCLIENT&&pt.y<px(compact()?80:panelTop)&&pt.x<px(width-52))return HTCAPTION;
      return r;
    }
    if(m==WM_COMMAND&&HWND(lp)==closeButton && closeButton){PostMessage(h,WM_CLOSE,0,0);return 0;}
  }
  if(m==WM_ERASEBKGND)return 1;
  if(m==WM_PAINT||m==WM_PRINTCLIENT){
    PAINTSTRUCT ps={}; HDC dc=m==WM_PAINT?BeginPaint(h,&ps):HDC(wp);
    draw(h,dc,role);
    if(m==WM_PAINT)EndPaint(h,&ps);
    return 0;
  }
  if((role>=Main && role<=Close)||role==Folder){
    if(m==WM_MOUSEMOVE&&!GetProp(h,L"KudeHover")){
      TRACKMOUSEEVENT e={sizeof(e),TME_LEAVE,h,0};TrackMouseEvent(&e);
      SetProp(h,L"KudeHover",HANDLE(1)); InvalidateRect(h,nullptr,FALSE);
    }
    if(m==WM_MOUSELEAVE)RemoveProp(h,L"KudeHover");
    if(m==WM_SETCURSOR){SetCursor(LoadCursor(nullptr,IDC_HAND));return TRUE;}
  }
  auto result=DefSubclassProc(h,m,wp,lp);
  if(role==Check&&mode==Remove&&(m==BM_SETCHECK||m==WM_LBUTTONUP||m==WM_KEYUP||m==BM_CLICK)){
    InvalidateRect(GetParent(h),nullptr,FALSE);
    InvalidateRect(GetDlgItem(host,IDOK),nullptr,FALSE);
  }
  if(m==WM_MOUSELEAVE||m==BM_SETCHECK||m==BM_SETSTATE||m==WM_SETTEXT||m==WM_KILLFOCUS||m==WM_SETFOCUS||
      (role==Progress&&(m==PBM_SETPOS||m==PBM_DELTAPOS||m==PBM_STEPIT)))InvalidateRect(h,nullptr,FALSE);
  return result;
}
void style(HWND h,Role role){
  SetWindowSubclass(h,paint,1,role);
  InvalidateRect(h,nullptr,FALSE);
}
}
extern "C" __declspec(dllexport) void __cdecl Surface(HWND parent,int page,HWND panel,HWND path,HWND browse,HWND check,HWND error,const wchar_t* hint){
  if(!host){
    HIGHCONTRAST hc={sizeof(hc)};
    if(SystemParametersInfo(SPI_GETHIGHCONTRAST,sizeof(hc),&hc,0)&&(hc.dwFlags&HCF_HIGHCONTRASTON))return;
    GdiplusStartupInput opts;
    if(GdiplusStartup(&token,&opts,nullptr)!=Ok)return;
    host=parent;
    scale=GetDpiForWindow(host)/96.f;
    inputFont=CreateFontW(-px(13),0,0,0,400,0,0,0,DEFAULT_CHARSET,0,0,CLEARTYPE_QUALITY,0,L"Microsoft YaHei UI");

    wchar_t exe[MAX_PATH]; GetModuleFileName(nullptr,exe,MAX_PATH);
    PrivateExtractIconsW(exe,0,px(42),px(42),&icon,nullptr,1,0);
    if(!icon)icon=CopyIcon(HICON(SendMessage(GetDlgItem(host,1039),STM_GETICON,0,0)));
    SetWindowLong(host,GWL_STYLE,(GetWindowLong(host,GWL_STYLE)&~(WS_CAPTION|WS_BORDER|WS_DLGFRAME))|WS_CLIPCHILDREN);
    SetWindowLong(host,GWL_EXSTYLE,GetWindowLong(host,GWL_EXSTYLE)&~(WS_EX_DLGMODALFRAME|WS_EX_WINDOWEDGE));
    style(host,Window);
    closeButton=CreateWindowW(L"BUTTON",L"关闭",WS_CHILD|BS_PUSHBUTTON,0,0,1,1,host,HMENU(5012),nullptr,nullptr);
    style(closeButton,Close);
  }
  mode=Page(page);
  title=text(GetDlgItem(host,1037));subtitle=text(GetDlgItem(host,1038));detail=hint;
  if(mode==Failed){
    title=L"操作未完成";
    subtitle=L"";
    if(detail.empty())detail=L"请关闭此窗口后重试。";
    ShowWindow(GetDlgItem(panel,1004),SW_HIDE);
  }
  for(int n:{1034,1035,1037,1038,1039,1045,1028,1256,3})ShowWindow(GetDlgItem(host,n),SW_HIDE);
  for(HWND c=GetWindow(host,GW_CHILD);c;c=GetWindow(c,GW_HWNDNEXT)){
    wchar_t cls[40];GetClassName(c,cls,40);
    if(!_wcsicmp(cls,L"Static"))ShowWindow(c,SW_HIDE);
  }
  HWND next=GetDlgItem(host,IDOK),cancel=GetDlgItem(host,IDCANCEL);
  dataChoice=mode==Remove?check:nullptr;
  const bool brief=mode==Finished||(optionPanel()&&!path);
  if(mode==Remove&&!path)subtitle=L"将移除程序和快捷方式。没有本机数据需要处理。";
  const bool manualProgress=mode==Busy&&!compact();
  height=compact()?125:(brief||(manualProgress&&!keepingData()))?154:formHeight;
  DeleteObject(inputBrush);
  inputBrush=CreateSolidBrush((mode==Install||optionPanel())?RGB(39,39,42):RGB(29,29,31));
  RECT r;GetWindowRect(host,&r);
  SetWindowPos(host,nullptr,(r.left+r.right-px(width))/2,((manualProgress||mode==Finished||mode==Removed)?r.top:(r.top+r.bottom-px(height))/2),px(width),px(height),SWP_NOZORDER|SWP_NOACTIVATE|SWP_FRAMECHANGED);
  if(panel){
    int top=compact()?86:panelTop;
    place(panel,0,top,width,height-top);
    SetWindowLong(panel,GWL_STYLE,GetWindowLong(panel,GWL_STYLE)|WS_CLIPCHILDREN);
    style(panel,Panel);
    for(HWND c=GetWindow(panel,GW_CHILD);c;c=GetWindow(c,GW_HWNDNEXT)){
      wchar_t cls[40];GetClassName(c,cls,40);
      if(!_wcsicmp(cls,L"Static")&&c!=error)ShowWindow(c,SW_HIDE);
    }
  }
  edit=path;
  if(path){
    SetWindowLong(path,GWL_EXSTYLE,GetWindowLong(path,GWL_EXSTYLE)&~WS_EX_CLIENTEDGE);
    SetWindowLong(path,GWL_STYLE,GetWindowLong(path,GWL_STYLE)&~WS_BORDER);
    int x=gutter+(optionPanel()?(dataChoice?38:15):(browse?12:0));
    int right=width-gutter-(optionPanel()?14:(browse?84:0));
    int y=optionPanel()?(mode==Removed&&detail.empty()?51:63):(browse?9+27:25);
    SetWindowPos(path,nullptr,px(x),px(y),px(right-x),px(21),SWP_FRAMECHANGED|SWP_NOZORDER|SWP_NOACTIVATE);
    SendMessage(path,WM_SETFONT,WPARAM(inputFont),TRUE);style(path,Input);
    SendMessage(path,EM_SETSEL,0,0);
    SendMessage(path,EM_SCROLLCARET,0,0);
  }
  if(browse){place(browse,width-gutter-74,32,68,28);style(browse,Browse);}
  finishClose=mode==Finished?check:nullptr;
  // Keep NSIS's close callback for dismissal and the native high-contrast layout.
  if(finishClose){ShowWindow(finishClose,SW_HIDE);EnableWindow(cancel,TRUE);}
  else if(mode==Removed&&check){place(check,width-gutter-113,7,102,27);style(check,Folder);}
  else if(check){place(check,dataChoice?gutter+13:gutter,dataChoice?3:70,185,36);style(check,Check);}
  if(error){place(error,gutter-1,mode==Install?100:57,bodyWidth,22);style(error,Error);}
  if(mode==Busy){
    progress=GetDlgItem(panel,1004);
    place(progress,gutter,keepingData()?actionY-panelTop+15:(compact()?4:23),bodyWidth,8);
    style(progress,Progress);
  }else{
    ShowWindow(cancel,SW_HIDE);
    place(next,gutter-1,brief?92:actionY,bodyWidth+2,38);
    style(next,Main);
    if(mode==Finished)SetFocus(next);
  }
  place(closeButton,width-43,11,30,30);
  ShowWindow(closeButton,mode==Busy?SW_HIDE:SW_SHOWNA);
  RedrawWindow(host,nullptr,nullptr,RDW_INVALIDATE|RDW_ALLCHILDREN);
}

// Uninstaller only. Refuse links, including nested junctions, before removing
// anything. Keep directory handles open without delete sharing while walking.
namespace {
struct DirectoryGuard {
  HANDLE file;
  explicit DirectoryGuard(const std::wstring& path):file(CreateFileW(path.c_str(),FILE_READ_ATTRIBUTES,
    FILE_SHARE_READ|FILE_SHARE_WRITE,nullptr,OPEN_EXISTING,
    FILE_FLAG_OPEN_REPARSE_POINT|FILE_FLAG_BACKUP_SEMANTICS,nullptr)){}
  bool valid() const {
    BY_HANDLE_FILE_INFORMATION info{};
    return file!=INVALID_HANDLE_VALUE && GetFileInformationByHandle(file,&info) &&
      (info.dwFileAttributes&(FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT))==FILE_ATTRIBUTE_DIRECTORY;
  }
  ~DirectoryGuard(){if(file!=INVALID_HANDLE_VALUE)CloseHandle(file);}
};
bool walkData(const std::wstring& path,bool erase,int depth=0){
  if(depth>96)return false;
  DirectoryGuard guard(path);
  if(!guard.valid())return false;
  WIN32_FIND_DATAW f{};
  HANDLE iter=FindFirstFileW((path+L"\\*").c_str(),&f);
  if(iter==INVALID_HANDLE_VALUE)return GetLastError()==ERROR_FILE_NOT_FOUND;
  bool ok=true;
  do{
    if(!wcscmp(f.cFileName,L".")||!wcscmp(f.cFileName,L".."))continue;
    if(f.dwFileAttributes&(FILE_ATTRIBUTE_REPARSE_POINT|FILE_ATTRIBUTE_READONLY)){ok=false;break;}
    const auto child=path+L"\\"+f.cFileName;
    if(f.dwFileAttributes&FILE_ATTRIBUTE_DIRECTORY)
      ok=walkData(child,erase,depth+1)&&(!erase||RemoveDirectoryW(child.c_str()));
    else if(erase)ok=DeleteFileW(child.c_str());
    else {
      HANDLE file=CreateFileW(child.c_str(),DELETE,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,
                             nullptr,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT,nullptr);
      ok=file!=INVALID_HANDLE_VALUE;
      if(ok)CloseHandle(file);
    }
    if(!ok)break;
  }while(FindNextFileW(iter,&f));
  ok=ok&&GetLastError()==ERROR_NO_MORE_FILES;
  FindClose(iter);
  return ok;
}
}
// 0 absent, 1 recognized, 2 unavailable or not owned by Kude.
extern "C" __declspec(dllexport) int __cdecl LocalData(const wchar_t* root,int erase){
  if(!root||wcslen(root)<4||root[1]!=L':'||root[2]!=L'\\')return 2;
  const auto base=std::wstring(L"\\\\?\\")+root;
  if(GetFileAttributesW(base.c_str())==INVALID_FILE_ATTRIBUTES)
    return GetLastError()==ERROR_FILE_NOT_FOUND?0:2;
  DirectoryGuard install(base);
  if(!install.valid())return 2;
  const auto data=base+L"\\data";
  if(GetFileAttributesW(data.c_str())==INVALID_FILE_ATTRIBUTES)
    return GetLastError()==ERROR_FILE_NOT_FOUND?0:2;
  {
    DirectoryGuard guard(data);
    if(!guard.valid())return 2;
    auto regular=[&](const wchar_t* name){
      DWORD a=GetFileAttributesW((data+name).c_str());
      return a!=INVALID_FILE_ATTRIBUTES&&!(a&(FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT));
    };
    if(!regular(L"\\.kude-local"))return 2;
    if(!erase)return 1;
    if(!walkData(data,false)||!walkData(data,true))return 2;
  }
  return RemoveDirectoryW(data.c_str())?0:2;
}
