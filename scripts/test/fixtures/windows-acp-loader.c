// SPDX-License-Identifier: Apache-2.0
// Test fixture only. Import just Kernel32 so the entry point runs before
// USER32 initializes. Each status encodes a fixed stage and a Win32 error.
// Do not emit paths, caller environment, arguments or arbitrary DLL names.
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <windows.h>
#include <bcrypt.h>

static void check(BOOL ok, DWORD stage) {
    if (!ok) ExitProcess((stage << 16) | (GetLastError() & 0xffff));
}

void entry(void) {
    static const WCHAR *const modules[] = {
        L"advapi32.dll", L"bcrypt.dll", L"ws2_32.dll", L"userenv.dll",
        L"user32.dll", L"gdi32.dll", L"ole32.dll", L"shell32.dll",
        L"crypt32.dll", L"psapi.dll", L"winmm.dll", L"iphlpapi.dll",
        L"dbghelp.dll", L"version.dll", L"ucrtbase.dll"
    };
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
    // Neither subsystem should acquire a console from the host.
    check(GetConsoleCP() == 0 && GetConsoleWindow() == NULL, 18);
    for (DWORD i = 0; i < ARRAYSIZE(modules); ++i) {
        check(LoadLibraryExW(modules[i], NULL, LOAD_LIBRARY_SEARCH_SYSTEM32) != NULL, i + 1);
    }
    HANDLE out = CreateFileW(L"loader.txt", GENERIC_WRITE, 0, NULL, CREATE_NEW,
                             FILE_ATTRIBUTE_NORMAL, NULL);
    check(out != INVALID_HANDLE_VALUE, 16);
    DWORD written = 0;
    check(WriteFile(out, "ok", 2, &written, NULL) && written == 2, 17);
    CloseHandle(out);
    // libuv initializes Winsock even for stdio-only programs. Check that
    // initialization independently, without creating or connecting a socket.
    HMODULE winsock = GetModuleHandleW(L"WS2_32");
    check(winsock != NULL, 19);
    int (WSAAPI *start)(WORD, LPWSADATA) =
        (int (WSAAPI *)(WORD, LPWSADATA))GetProcAddress(winsock, "WSAStartup");
    check(start != NULL, 19);
    int (WSAAPI *cleanup)(void) = (int (WSAAPI *)(void))GetProcAddress(winsock, "WSACleanup");
    check(cleanup != NULL, 19);
    static WSADATA data;
    int status = start(MAKEWORD(2, 2), &data);
    if (status == 0) cleanup();
    if (status != WSASYSCALLFAILURE) ExitProcess((20 << 16) | (status & 0xffff));
    HMODULE crypto = GetModuleHandleW(L"BCRYPT");
    check(crypto != NULL, 21);
    NTSTATUS (WINAPI *randomBytes)(BCRYPT_ALG_HANDLE, PUCHAR, ULONG, ULONG) =
        (NTSTATUS (WINAPI *)(BCRYPT_ALG_HANDLE, PUCHAR, ULONG, ULONG))GetProcAddress(crypto, "BCryptGenRandom");
    check(randomBytes != NULL, 21);
    static unsigned char sample[32];
    NTSTATUS generated = randomBytes(NULL, sample, sizeof(sample), BCRYPT_USE_SYSTEM_PREFERRED_RNG);
    if (generated != 0) ExitProcess((22 << 16) | (generated & 0xffff));
    SecureZeroMemory(sample, sizeof(sample));
    ExitProcess(0);
}
