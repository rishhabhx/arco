//! where Windows looks for the DLLs a library loads by name: a folder of arco's own, before the system's.

use std::os::windows::ffi::OsStrExt;
use std::path::Path;

/// makes `dir` the folder searched after the executable's own for a DLL loaded by name (`SetDllDirectoryW`):
/// how Microsoft's ConPTY (conpty.dll, with its OpenConsole.exe beside it) is found wherever arco keeps it.
/// whether Windows took it.
#[allow(unsafe_code, reason = "a Windows API call, with the argument checked below")]
pub fn prefer_dll_directory(dir: &Path) -> bool {
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    // SAFETY: `wide` is a NUL-terminated UTF-16 string that lives until the call returns, and the call keeps
    // no pointer to it (Windows copies the folder's name).
    let ok = unsafe { windows_sys::Win32::System::LibraryLoader::SetDllDirectoryW(wide.as_ptr()) };
    ok != 0
}
