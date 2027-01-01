#define UNICODE
#include <windows.h>
#include <string>
#include <vector>
#include <set>

// Both setup and uninstall use the same build-time list. Never enumerate
// the user's install tree to decide what should be removed.
namespace {
using Path = std::wstring;
constexpr const wchar_t* files[] = {
#include "payload.inc"
};
constexpr DWORD blocked = FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_READONLY;
enum Result { Ok, InUse, UnsafePath, Incomplete, RestoreFailed, CleanupFailed };

struct Entry {
  Path live, staged, backup;
  bool exists = false, saved = false, applied = false;
};

bool missing(){
  DWORD e=GetLastError();
  return e==ERROR_FILE_NOT_FOUND || e==ERROR_PATH_NOT_FOUND;
}

bool realFolder(const Path& path){
  DWORD attr=GetFileAttributesW(path.c_str());
  return attr!=INVALID_FILE_ATTRIBUTES &&
    (attr & (FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT))==FILE_ATTRIBUTE_DIRECTORY;
}

struct Plan {
  std::vector<Entry> entries;
  std::set<Path> checked;
  std::vector<Path> created;

  bool parents(const Path& path, bool create){
    auto pos=path.find_last_of(L'\\');
    if(pos==Path::npos)return true;
    auto parent=path.substr(0,pos);
    if(checked.count(parent))return true;
    if(!parents(parent,create))return false;
    DWORD attr=GetFileAttributesW(parent.c_str());
    if(attr!=INVALID_FILE_ATTRIBUTES){
      if(!(attr&FILE_ATTRIBUTE_DIRECTORY)||(attr&FILE_ATTRIBUTE_REPARSE_POINT))return false;
    }else{
      if(!missing())return false;
      if(!create)return true;
      if(!CreateDirectoryW(parent.c_str(),nullptr))return false;
      created.push_back(parent);
    }
    checked.insert(parent);
    return true;
  }

  Result prepare(const Path& root,const Path& stage,bool remove){
    if(!realFolder(root)||!realFolder(stage)||stage.find_last_of(L'\\')!=root.size()||
       stage.compare(0,root.size(),root)!=0)return UnsafePath;
    checked.insert(root);
    checked.insert(stage);
    for(auto name:files){
      // The uninstaller may be running in place. NSIS handles it last.
      if(remove&&!wcscmp(name,L"uninstall.exe"))continue;
      Entry e{root+L"\\"+name,stage+L"\\"+name,stage+L"\\old-"+std::to_wstring(entries.size())};
      if(!remove){
        if(!parents(e.staged,false)||(GetFileAttributesW(e.staged.c_str())&blocked))return Incomplete;
      }
      if(!parents(e.live,!remove))return UnsafePath;
      DWORD attr=GetFileAttributesW(e.live.c_str());
      if(attr==INVALID_FILE_ATTRIBUTES){
        if(!missing())return InUse;
      }else{
        if(attr&blocked)return UnsafePath;
        HANDLE file=CreateFileW(e.live.c_str(),DELETE|GENERIC_WRITE,0,nullptr,OPEN_EXISTING,
                                FILE_FLAG_OPEN_REPARSE_POINT,nullptr);
        if(file==INVALID_HANDLE_VALUE)return InUse;
        CloseHandle(file);
        e.exists=true;
      }
      entries.push_back(e);
    }
    return Ok;
  }

  Result undo(Result error){
    // Restore the executable last. Never overwrite a file created concurrently.
    for(auto it=entries.rbegin();it!=entries.rend();++it){
      if(it->applied&&!MoveFileW(it->live.c_str(),it->staged.c_str()))error=RestoreFailed;
      if(it->saved&&!MoveFileW(it->backup.c_str(),it->live.c_str()))error=RestoreFailed;
    }
    for(auto it=created.rbegin();it!=created.rend();++it)RemoveDirectoryW(it->c_str());
    return error;
  }

  Result apply(bool remove){
    for(auto& e:entries){
      if(!e.exists)continue;
      if(!MoveFileW(e.live.c_str(),e.backup.c_str()))return undo(InUse);
      e.saved=true;
    }
    if(!remove){
      for(auto it=entries.rbegin();it!=entries.rend();++it){
        if(!MoveFileW(it->staged.c_str(),it->live.c_str()))return undo(InUse);
        it->applied=true;
#ifdef KUDE_TEST_BUILD
        if(it==entries.rbegin()+1&&GetEnvironmentVariableW(L"KUDE_TEST_FAIL_AFTER_SWAP",nullptr,0))
          return undo(Incomplete);
#endif
      }
    }
    Result result=Ok;
    for(auto& e:entries){
      if(e.saved&&!DeleteFileW(e.backup.c_str()))result=CleanupFailed;
    }
    return result;
  }
};
}

extern "C" __declspec(dllexport) int __cdecl SwapPayload(const wchar_t* root,const wchar_t* stage,int remove){
  Plan plan;
  try {
    auto status=plan.prepare(root,stage,remove!=0);
    if(status!=Ok)return plan.undo(status);
    return plan.apply(remove!=0);
  } catch(...) {
    return plan.undo(Incomplete);
  }
}
