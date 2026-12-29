// SPDX-License-Identifier: Apache-2.0
// Windows private file and attachment-pipe primitives. No network listeners or
// credential files. The JavaScript caller supplies the canonical launch frame.
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <userenv.h>
#include <shlobj.h>
#include <node_api.h>
#include "offline-node.h"
#include <uv.h>
#include <algorithm>
#include <array>
#include <cstddef>
#include <cstring>
#include <memory>
#include <string>
#include <thread>
#include <vector>

namespace {
constexpr DWORD kTimeout = 2000;
constexpr DWORD kFrame = 4096;
constexpr DWORD kInstances = 16;
constexpr char kNoncePrefix[] = "{\"nonce\":\"";

struct Handle {
  HANDLE value = INVALID_HANDLE_VALUE;
  Handle() = default;
  explicit Handle(HANDLE handle) : value(handle) {}
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  Handle(Handle&& other) noexcept : value(other.value) { other.value = INVALID_HANDLE_VALUE; }
  Handle& operator=(Handle&& other) noexcept {
    if (this != &other) { reset(); value = other.value; other.value = INVALID_HANDLE_VALUE; }
    return *this;
  }
  ~Handle() { reset(); }
  explicit operator bool() const { return value != INVALID_HANDLE_VALUE && value != nullptr; }
  void reset() { if (*this) CloseHandle(value); value = INVALID_HANDLE_VALUE; }
};
struct LocalFreeDeleter { void operator()(void* p) const { if (p) LocalFree(p); } };
using Local = std::unique_ptr<void, LocalFreeDeleter>;

struct Identity {
  std::vector<unsigned char> sid;
  LUID logon{};
};
bool identity(HANDLE process, Identity& result) {
  HANDLE raw = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY, &raw)) return false;
  Handle token(raw);
  DWORD length = 0;
  GetTokenInformation(token.value, TokenUser, nullptr, 0, &length);
  if (length == 0 || length > 65536) return false;
  std::vector<unsigned char> buffer(length);
  if (!GetTokenInformation(token.value, TokenUser, buffer.data(), length, &length)) return false;
  PSID sid = reinterpret_cast<TOKEN_USER*>(buffer.data())->User.Sid;
  if (!IsValidSid(sid)) return false;
  result.sid.resize(GetLengthSid(sid));
  if (!CopySid(static_cast<DWORD>(result.sid.size()), result.sid.data(), sid)) return false;
  TOKEN_STATISTICS statistics{};
  if (!GetTokenInformation(token.value, TokenStatistics, &statistics, sizeof(statistics), &length)) return false;
  result.logon = statistics.AuthenticationId;
  return true;
}
bool equalSid(PSID sid, const Identity& who) {
  return sid && IsValidSid(sid) && EqualSid(sid, const_cast<unsigned char*>(who.sid.data()));
}
bool sameIdentity(const Identity& a, const Identity& b) {
  return a.sid == b.sid && a.logon.LowPart == b.logon.LowPart && a.logon.HighPart == b.logon.HighPart;
}
Handle samePeer(ULONG pid, const Identity& self) {
  if (!pid) return {};
  Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
  Identity other;
  if (!process || !identity(process.value, other) || !sameIdentity(self, other)) return {};
  return process;
}

// Report only the failed condition and Windows error number, never paths or SIDs.
bool refused(std::string* diagnostic, const char* condition, DWORD error = ERROR_SUCCESS) {
  if (diagnostic) {
    *diagnostic = condition;
    if (error != ERROR_SUCCESS) *diagnostic += " (Windows error " + std::to_string(error) + ")";
  }
  return false;
}

// Match WindowsIdentity.Owner and WindowsPrincipal.IsInRole in the standalone
// worktree verifier. Group ownership alone is not evidence of this account.
bool administrativeDefault(PSID owner) {
  HANDLE raw = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw)) return false;
  Handle token(raw);
  alignas(TOKEN_OWNER) unsigned char storage[sizeof(TOKEN_OWNER) + SECURITY_MAX_SID_SIZE]{};
  DWORD size = 0;
  if (!GetTokenInformation(token.value, TokenOwner, storage, sizeof(storage), &size)) return false;
  PSID defaultOwner = reinterpret_cast<TOKEN_OWNER*>(storage)->Owner;
  BOOL member = FALSE;
  return defaultOwner && IsValidSid(defaultOwner) && EqualSid(defaultOwner, owner) &&
         CheckTokenMembership(nullptr, owner, &member) && member;
}

// Storage may inherit the standard profile grants to SYSTEM and Administrators.
// A named pipe uses a stricter DACL and requires the exact user's owner and grant.
bool privateAcl(HANDLE handle, const Identity& self, bool pipe, bool privateOnly = true, std::string* diagnostic = nullptr, int* reviewedMode = nullptr, bool worktree = false) {
  PSID owner = nullptr;
  PACL acl = nullptr;
  PSECURITY_DESCRIPTOR raw = nullptr;
  const DWORD status = GetSecurityInfo(handle, pipe ? SE_KERNEL_OBJECT : SE_FILE_OBJECT,
      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &owner, nullptr, &acl, nullptr, &raw);
  Local descriptor(raw);
  if (status != ERROR_SUCCESS) return refused(diagnostic, "Could not inspect the security descriptor", status);
  if (!owner || !acl || !IsValidSid(owner) || !IsValidAcl(acl)) return refused(diagnostic, "Missing or invalid owner or DACL");
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  if (!GetSecurityDescriptorControl(raw, &control, &revision) || !(control & SE_DACL_PRESENT)) return refused(diagnostic, "Missing DACL control");
  if (pipe && !(control & SE_DACL_PROTECTED)) return refused(diagnostic, "The pipe DACL is not protected");
  const bool own = equalSid(owner, self);
  const bool admin = !pipe && IsWellKnownSid(owner, WinBuiltinAdministratorsSid);
  if (!own && (!admin || (worktree && !administrativeDefault(owner))))
    return refused(diagnostic, worktree ? "owner" : "The owner is outside the trusted storage principals");
  bool selfAccess = false;
  for (DWORD i = 0; i < acl->AceCount; ++i) {
    void* rawAce = nullptr;
    if (!GetAce(acl, i, &rawAce)) return refused(diagnostic, "Could not inspect an access entry", GetLastError());
    const auto* header = static_cast<ACE_HEADER*>(rawAce);
    if (header->AceType == ACCESS_DENIED_ACE_TYPE && !pipe) continue;
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) return refused(diagnostic, "Unsupported access entry type");
    const auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(rawAce);
    PSID sid = const_cast<DWORD*>(&ace->SidStart);
    if (!IsValidSid(sid)) return refused(diagnostic, "Invalid access entry identity");
    const bool user = equalSid(sid, self);
    // Only our exact protected, owner-only grant represents reviewed executable
    // intent. Inherited FullControl on an ordinary checkout is not an opt-in.
    if (reviewedMode && own && user && (control & SE_DACL_PROTECTED) && acl->AceCount == 1 && header->AceFlags == 0) {
      constexpr DWORD rw = FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE;
      if (ace->Mask == rw) *reviewedMode = 0600;
      if (ace->Mask == (rw | FILE_EXECUTE)) *reviewedMode = 0700;
    }
    const bool inheritOnly = (header->AceFlags & INHERIT_ONLY_ACE) != 0;
    if (pipe && (!user || header->AceFlags != 0)) return refused(diagnostic, "Unexpected pipe access entry");
    const bool trusted = user || (!pipe && (IsWellKnownSid(sid, WinLocalSystemSid) || IsWellKnownSid(sid, WinBuiltinAdministratorsSid) ||
        (inheritOnly && IsWellKnownSid(sid, WinCreatorOwnerSid)) || (worktree && IsWellKnownSid(sid, WinCreatorOwnerRightsSid))));
    constexpr DWORD writes = FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES |
        FILE_DELETE_CHILD | DELETE | WRITE_DAC | WRITE_OWNER | GENERIC_WRITE | GENERIC_ALL;
    if (!trusted && (ace->Mask & (privateOnly ? 0xffffffffu : writes))) return refused(diagnostic, worktree ? "access" : "An untrusted principal has access");
    if (user && !inheritOnly && ((ace->Mask & FILE_ALL_ACCESS) == FILE_ALL_ACCESS || (!worktree && (ace->Mask & GENERIC_ALL)))) selfAccess = true;
  }
  if ((!pipe && own) || selfAccess) return true;
  return refused(diagnostic, worktree ? "account" : "The current user has no verified full-access entry");
}

bool localPath(const std::wstring& path) {
  if (path.size() < 3 || path[1] != L':' || path[2] != L'\\' || path.find(L':', 2) != std::wstring::npos) return false;
  const UINT type = GetDriveTypeW(path.substr(0, 3).c_str());
  if (type != DRIVE_FIXED && type != DRIVE_RAMDISK) return false;
  // Inspect each existing component, including junctions in ancestors. This
  // permits ordinary drive-letter and 8.3 aliases but refuses redirected paths.
  for (size_t from = 3;;) {
    const auto end = path.find(L'\\', from);
    const auto component = path.substr(0, end);
    // Avoid the different normalization of trailing dots and spaces in
    // Win32 and extended-length path lookups.
    if (component.size() <= from || component.back() == L'.' || component.back() == L' ') return false;
    const DWORD attributes = GetFileAttributesW((L"\\\\?\\" + component).c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_REPARSE_POINT)) return false;
    if (end == std::wstring::npos) break;
    from = end + 1;
  }
  return true;
}
bool privatePath(const std::wstring& path, bool directory, bool privateOnly, std::string* diagnostic = nullptr, bool worktree = false) {
  Identity self;
  if (!localPath(path)) return refused(diagnostic, "The path is redirected, missing or unsupported");
  if (!identity(GetCurrentProcess(), self)) return refused(diagnostic, "Could not inspect the current identity");
  Handle file(CreateFileW((L"\\\\?\\" + path).c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr));
  BY_HANDLE_FILE_INFORMATION info{};
  DWORD flags = 0;
  if (!file) return refused(diagnostic, "Could not open the storage object", GetLastError());
  if (GetFileType(file.value) != FILE_TYPE_DISK) return refused(diagnostic, "Storage is not a disk file");
  if (!GetFileInformationByHandle(file.value, &info)) return refused(diagnostic, "Could not inspect file identity", GetLastError());
  if (!GetVolumeInformationByHandleW(file.value, nullptr, 0, nullptr, nullptr, &flags, nullptr, 0)) return refused(diagnostic, "Could not inspect the volume", GetLastError());
  if (!(flags & FILE_PERSISTENT_ACLS)) return refused(diagnostic, "The volume has no persistent ACLs");
  if ((info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
      (bool(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != directory) || (!directory && info.nNumberOfLinks != 1)) return refused(diagnostic, "Unexpected file type, reparse point or link count");
  return privateAcl(file.value, self, false, privateOnly, diagnostic, nullptr, worktree);
}

bool validHex(const std::string& s) {
  return std::all_of(s.begin(), s.end(), [](char c) { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'); });
}
bool pipeName(const std::wstring& name) {
  const std::wstring prefix = L"\\\\.\\pipe\\mermaide-attach-";
  return name.size() == prefix.size() + 32 && name.compare(0, prefix.size(), prefix) == 0 &&
      std::all_of(name.begin() + prefix.size(), name.end(), [](wchar_t c) { return (c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f'); });
}
DWORD remaining(ULONGLONG deadline) {
  const auto now = GetTickCount64();
  return deadline > now ? static_cast<DWORD>(deadline - now) : 0;
}
// Complete or cancel every overlapped operation before its stack storage goes
// away. A stop event interrupts both the listener and connected clients.
template<typename Start>
bool io(HANDLE pipe, HANDLE stop, DWORD timeout, DWORD& bytes, Start start, bool connecting = false) {
  Handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  if (!event) return false;
  OVERLAPPED operation{};
  operation.hEvent = event.value;
  bytes = 0;
  if (start(&operation)) return connecting || GetOverlappedResult(pipe, &operation, &bytes, FALSE) != FALSE;
  const auto error = GetLastError();
  if (connecting && error == ERROR_PIPE_CONNECTED) return true;
  if (error != ERROR_IO_PENDING) return false;
  const HANDLE handles[] = { event.value, stop };
  if (WaitForMultipleObjects(stop ? 2 : 1, handles, FALSE, timeout) == WAIT_OBJECT_0) {
    return GetOverlappedResult(pipe, &operation, &bytes, FALSE) != FALSE;
  }
  CancelIoEx(pipe, &operation);
  GetOverlappedResult(pipe, &operation, &bytes, TRUE);
  return false;
}
bool readFrame(HANDLE pipe, HANDLE stop, ULONGLONG deadline, std::string& frame) {
  std::array<char, kFrame> buffer{};
  DWORD bytes = 0;
  if (!remaining(deadline) || !io(pipe, stop, remaining(deadline), bytes, [&](OVERLAPPED* op) {
        return ReadFile(pipe, buffer.data(), kFrame, &bytes, op);
      })) return false;
  if (!bytes || bytes > kFrame) return false;
  frame.assign(buffer.data(), bytes);
  return true;
}
bool writeFrame(HANDLE pipe, HANDLE stop, ULONGLONG deadline, const std::string& frame) {
  DWORD bytes = 0;
  return remaining(deadline) && frame.size() <= kFrame && io(pipe, stop, remaining(deadline), bytes, [&](OVERLAPPED* op) {
    return WriteFile(pipe, frame.data(), static_cast<DWORD>(frame.size()), &bytes, op);
  }) && bytes == frame.size();
}

class Broker {
 public:
  Broker(std::string requestSuffix, std::string replySuffix) : requestSuffix_(std::move(requestSuffix)), replySuffix_(std::move(replySuffix)) {}
  ~Broker() { close(); if (!replySuffix_.empty()) SecureZeroMemory(replySuffix_.data(), replySuffix_.size()); }
  bool start(const std::wstring& name, std::string& diagnostic) {
    if (!identity(GetCurrentProcess(), self_)) return refused(&diagnostic, "Could not inspect the current identity");
    stop_ = Handle(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    if (!stop_) return refused(&diagnostic, "Could not create the pipe stop event", GetLastError());
    LPWSTR sid = nullptr;
    if (!ConvertSidToStringSidW(self_.sid.data(), &sid)) return refused(&diagnostic, "Could not construct the pipe user identity", GetLastError());
    Local sidMemory(sid);
    const std::wstring sddl = std::wstring(L"O:") + sid + L"D:P(A;;GA;;;" + sid + L")";
    PSECURITY_DESCRIPTOR raw = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &raw, nullptr)) return refused(&diagnostic, "Could not construct the pipe security descriptor", GetLastError());
    Local descriptor(raw);
    SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), raw, FALSE};
    for (DWORD i = 0; i < kInstances; ++i) {
      Handle pipe(CreateNamedPipeW(name.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | (i == 0 ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
          PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
          kInstances, kFrame, kFrame, kTimeout, &attributes));
      if (!pipe) return refused(&diagnostic, "Could not create a pipe instance", GetLastError());
      if (!privateAcl(pipe.value, self_, true, true, &diagnostic)) return false;
      pipes_.push_back(std::move(pipe));
    }
    for (const auto& pipe : pipes_) threads_.emplace_back([this, value = pipe.value] { serve(value); });
    return true;
  }
  void close() {
    if (stop_) SetEvent(stop_.value);
    for (auto& thread : threads_) if (thread.joinable()) thread.join();
    threads_.clear(); pipes_.clear(); stop_.reset();
  }
 private:
  void serve(HANDLE pipe) noexcept {
    try {
      while (WaitForSingleObject(stop_.value, 0) == WAIT_TIMEOUT) {
        DWORD ignored = 0;
        if (!io(pipe, stop_.value, INFINITE, ignored, [&](OVERLAPPED* op) { return ConnectNamedPipe(pipe, op); }, true)) return;
        const auto deadline = GetTickCount64() + kTimeout;
        ULONG pid = 0;
        Handle peer;
        if (GetNamedPipeClientProcessId(pipe, &pid)) peer = samePeer(pid, self_);
        std::string frame;
        const size_t prefix = sizeof(kNoncePrefix) - 1;
        if (peer && privateAcl(pipe, self_, true) && readFrame(pipe, stop_.value, deadline, frame) &&
            frame.size() == prefix + 32 + requestSuffix_.size() && frame.compare(0, prefix, kNoncePrefix) == 0 &&
            frame.compare(prefix + 32, requestSuffix_.size(), requestSuffix_) == 0 && validHex(frame.substr(prefix, 32))) {
          ULONG confirmed = 0;
          if (GetNamedPipeClientProcessId(pipe, &confirmed) && confirmed == pid) {
            std::string reply = frame.substr(0, prefix + 32) + replySuffix_;
            if (writeFrame(pipe, stop_.value, deadline, reply)) {
              // Keep the pipe connected until the client has consumed the reply.
              std::string ack; readFrame(pipe, stop_.value, deadline, ack);
            }
            SecureZeroMemory(reply.data(), reply.size());
          }
        }
        DisconnectNamedPipe(pipe);
      }
    } catch (...) { DisconnectNamedPipe(pipe); }
  }
  Identity self_;
  Handle stop_;
  std::vector<Handle> pipes_;
  std::vector<std::thread> threads_;
  std::string requestSuffix_, replySuffix_;
};

std::string exchange(const std::wstring& name, DWORD expectedPid, const std::string& request, ULONGLONG deadline, HANDLE stop, std::string& diagnostic) {
  const auto reject = [&](const char* condition, DWORD error = ERROR_SUCCESS) {
    refused(&diagnostic, condition, error);
    return std::string{};
  };
  Identity self;
  if (!identity(GetCurrentProcess(), self)) return reject("Could not inspect the client identity");
  Handle pipe;
  while (remaining(deadline) && WaitForSingleObject(stop, 0) == WAIT_TIMEOUT) {
    pipe = Handle(CreateFileW(name.c_str(), FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE,
        0, nullptr, OPEN_EXISTING, FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr));
    if (pipe) break;
    const DWORD error = GetLastError();
    if (error != ERROR_PIPE_BUSY) return reject("Could not open the local pipe", error);
    const DWORD wait = remaining(deadline);
    if (!wait) return reject("The pipe was busy at the deadline");
    if (!WaitNamedPipeW(name.c_str(), std::min<DWORD>(wait, 50)) && GetLastError() != ERROR_SEM_TIMEOUT) return reject("Could not wait for the local pipe", GetLastError());
  }
  if (WaitForSingleObject(stop, 0) != WAIT_TIMEOUT || !pipe) return reject("The attachment was cancelled or timed out");
  ULONG pid = 0;
  if (!GetNamedPipeServerProcessId(pipe.value, &pid) || pid != expectedPid) return reject("The server process does not match the advertised launch");
  if (!privateAcl(pipe.value, self, true, true, &diagnostic)) return {};
  Handle peer = samePeer(pid, self);
  if (!peer) return reject("The server account or logon does not match the client");
  DWORD mode = PIPE_READMODE_MESSAGE;
  if (!SetNamedPipeHandleState(pipe.value, &mode, nullptr, nullptr)) return reject("Could not set the pipe message mode", GetLastError());
  if (!writeFrame(pipe.value, stop, deadline, request)) return reject("The request could not be sent within its frame deadline");
  std::string reply;
  if (!readFrame(pipe.value, stop, deadline, reply)) return reject("No valid response within the frame deadline");
  ULONG confirmed = 0;
  if (!GetNamedPipeServerProcessId(pipe.value, &confirmed) || confirmed != pid) return reject("The server process changed during the request");
  if (!privateAcl(pipe.value, self, true, true, &diagnostic)) return {};
  writeFrame(pipe.value, stop, deadline, "\n");
  return reply;
}

napi_value fail(napi_env env, const char* message) { napi_throw_error(env, nullptr, message); return nullptr; }
bool stringArg(napi_env env, napi_value value, std::string& result) {
  size_t size = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &size) != napi_ok || size > kFrame) return false;
  std::vector<char> buffer(size + 1);
  if (napi_get_value_string_utf8(env, value, buffer.data(), buffer.size(), &size) != napi_ok) return false;
  result.assign(buffer.data(), size);
  return result.find('\0') == std::string::npos;
}
bool wideArg(napi_env env, napi_value value, std::wstring& result) {
  size_t size = 0;
  if (napi_get_value_string_utf16(env, value, nullptr, 0, &size) != napi_ok || size > 32760) return false;
  std::vector<char16_t> buffer(size + 1);
  if (napi_get_value_string_utf16(env, value, buffer.data(), buffer.size(), &size) != napi_ok) return false;
  result.assign(buffer.begin(), buffer.begin() + size);
  return result.find(L'\0') == std::wstring::npos;
}
#include "windows-acp.h"

napi_value worktreeDirectory(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1]; std::wstring path;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 || !wideArg(env, argv[0], path))
    return fail(env, "Invalid worktree directory request.");
  try {
    std::string status;
    if (privatePath(path, true, true, &status, true)) status = "ok";
    else if (status != "owner" && status != "account" && status != "access") status = "descriptor";
    napi_value result;
    if (napi_create_string_utf8(env, status.c_str(), status.size(), &result) == napi_ok) return result;
  } catch (...) {}
  return fail(env, "Worktree verification failed.");
}

napi_value verify(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value argv[3]; std::wstring path; bool directory = false, privateOnly = true;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3 ||
      !wideArg(env, argv[0], path) || napi_get_value_bool(env, argv[1], &directory) != napi_ok || napi_get_value_bool(env, argv[2], &privateOnly) != napi_ok) return fail(env, "Invalid Windows ACL verification request.");
  try {
    std::string diagnostic;
    if (!privatePath(path, directory, privateOnly, &diagnostic)) return fail(env, ("Windows storage requires private, user-owned ACLs and unlinked local files and directories. " + diagnostic).c_str());
  }
  catch (...) { return fail(env, "Windows storage ACL verification failed."); }
  napi_value result; napi_get_undefined(env, &result); return result;
}
// Read permissions from the descriptor used to read the bytes. Do not reopen
// by name or close the handle borrowed from Node.
napi_value reviewedMode(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1]; int32_t fd = -1;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, argv[0], &fd) != napi_ok || fd < 0) return fail(env, "Invalid reviewed file descriptor.");
  try {
    HANDLE file = uv_get_osfhandle(fd);
    BY_HANDLE_FILE_INFORMATION details{};
    DWORD flags = 0;
    Identity self;
    int mode = 0666; // Ordinary, unmanaged Windows file.
    if (file == INVALID_HANDLE_VALUE || GetFileType(file) != FILE_TYPE_DISK ||
        !GetFileInformationByHandle(file, &details) || details.nNumberOfLinks != 1 ||
        (details.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) ||
        !GetVolumeInformationByHandleW(file, nullptr, 0, nullptr, nullptr, &flags, nullptr, 0) ||
        !(flags & FILE_PERSISTENT_ACLS) || !identity(GetCurrentProcess(), self) ||
        !privateAcl(file, self, false, false, nullptr, &mode)) return fail(env, "Unsafe reviewed file identity or ACL.");
    if (details.dwFileAttributes & FILE_ATTRIBUTE_READONLY) mode &= ~0222;
    napi_value result; napi_create_int32(env, mode, &result); return result;
  } catch (...) { return fail(env, "Could not inspect the reviewed file ACL."); }
}

// A new sibling gets its final protected ACL at creation, before any reviewed
// bytes are written. Never edit the permissions of an existing destination.
napi_value createReviewedFile(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value argv[3]; std::wstring path; bool executable = false;
  void* bytes = nullptr; size_t length = 0;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3 ||
      !wideArg(env, argv[0], path) || napi_get_value_bool(env, argv[1], &executable) != napi_ok ||
      napi_get_buffer_info(env, argv[2], &bytes, &length) != napi_ok || length > 1048576) return fail(env, "Invalid reviewed file.");
  try {
    const auto separator = path.find_last_of(L'\\');
    if (separator == std::wstring::npos || separator < 3 || path.find(L':', 2) != std::wstring::npos ||
        !privatePath(path.substr(0, separator), true, false)) return fail(env, "Unsafe reviewed file parent.");
    Identity self;
    LPWSTR sid = nullptr;
    if (!identity(GetCurrentProcess(), self) || !ConvertSidToStringSidW(self.sid.data(), &sid)) return fail(env, "Could not identify the reviewed file owner.");
    Local sidMemory(sid);
    const std::wstring sddl = std::wstring(L"O:") + sid + L"D:P(A;;FRFWSD" + (executable ? L"FX" : L"") + L";;;" + sid + L")";
    PSECURITY_DESCRIPTOR raw = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &raw, nullptr)) return fail(env, "Could not create the reviewed file ACL.");
    Local descriptor(raw);
    SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), raw, FALSE};
    Handle file(CreateFileW((L"\\\\?\\" + path).c_str(), GENERIC_WRITE | READ_CONTROL | DELETE, 0,
        &attributes, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr));
    if (!file) return fail(env, "Could not create the reviewed file.");
    int mode = 0;
    DWORD written = 0;
    if (!privateAcl(file.value, self, false, true, nullptr, &mode) || mode != (executable ? 0700 : 0600) ||
        (length && (!WriteFile(file.value, bytes, static_cast<DWORD>(length), &written, nullptr) || written != length)) ||
        !FlushFileBuffers(file.value)) {
      FILE_DISPOSITION_INFO remove{TRUE};
      SetFileInformationByHandle(file.value, FileDispositionInfo, &remove, sizeof(remove));
      return fail(env, "Could not verify or write the reviewed file.");
    }
  } catch (...) { return fail(env, "Could not write the reviewed file."); }
  napi_value result; napi_get_undefined(env, &result); return result;
}

// New directories receive a protected inheritable DACL rather than relying on
// the default token DACL. The caller verifies every existing parent before use.
napi_value createDirectory(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1]; std::wstring path;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 || !wideArg(env, argv[0], path)) return fail(env, "Invalid Windows private directory path.");
  try {
    const auto separator = path.find_last_of(L'\\');
    std::string diagnostic;
    if (separator == std::wstring::npos || separator < 3 || !privatePath(path.substr(0, separator), true, false, &diagnostic)) return fail(env, ("The Windows private directory parent is unsafe. " + diagnostic).c_str());
    Identity self;
    if (!identity(GetCurrentProcess(), self)) return fail(env, "Could not verify the Windows storage user.");
    LPWSTR sid = nullptr;
    if (!ConvertSidToStringSidW(self.sid.data(), &sid)) return fail(env, "Could not verify the Windows storage user.");
    Local sidMemory(sid);
    const std::wstring sddl = std::wstring(L"O:") + sid + L"D:P(A;OICI;FA;;;" + sid + L")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
    PSECURITY_DESCRIPTOR raw = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &raw, nullptr)) return fail(env, "Could not create a private Windows storage ACL.");
    Local descriptor(raw);
    SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), raw, FALSE};
    if (!CreateDirectoryW((L"\\\\?\\" + path).c_str(), &attributes) && GetLastError() != ERROR_ALREADY_EXISTS) return fail(env, "Could not create the private Windows storage directory.");
    if (!privatePath(path, true, true, &diagnostic)) return fail(env, ("The created Windows storage directory failed ACL verification. " + diagnostic).c_str());
  } catch (...) { return fail(env, "Could not create the private Windows storage directory."); }
  napi_value result; napi_get_undefined(env, &result); return result;
}
// NTFS normally refuses to rename over a read-only destination. The extended
// rename operation performs the replacement atomically without first changing
// the old object's attributes. It still requires the OS to allow replacement,
// including write-attributes access to the destination.
napi_value replaceReadonlyFile(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2]; std::wstring source, target;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      !wideArg(env, argv[0], source) || !wideArg(env, argv[1], target)) return fail(env, "Invalid private Windows replacement paths.");
  try {
    const auto sourceSeparator = source.find_last_of(L'\\'), targetSeparator = target.find_last_of(L'\\');
    if (sourceSeparator == std::wstring::npos || targetSeparator == std::wstring::npos || source == target ||
        source.substr(0, sourceSeparator) != target.substr(0, targetSeparator)) return fail(env, "A private replacement must stay in its own directory.");
    std::string diagnostic;
    if (!privatePath(source.substr(0, sourceSeparator), true, true, &diagnostic) ||
        !privatePath(source, false, true, &diagnostic) || !privatePath(target, false, true, &diagnostic)) return fail(env, ("Unsafe Windows replacement ACL or identity. " + diagnostic).c_str());
    Identity self;
    if (!identity(GetCurrentProcess(), self)) return fail(env, "Could not identify the private Windows replacement owner.");
    Handle file(CreateFileW((L"\\\\?\\" + source).c_str(), DELETE | READ_CONTROL | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    BY_HANDLE_FILE_INFORMATION details{};
    if (!file || !GetFileInformationByHandle(file.value, &details) || details.nNumberOfLinks != 1 ||
        (details.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) || !privateAcl(file.value, self, false, true, &diagnostic)) return fail(env, ("Could not verify the opened Windows replacement source. " + diagnostic).c_str());
    const auto attributes = GetFileAttributesW((L"\\\\?\\" + target).c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES || !(attributes & FILE_ATTRIBUTE_READONLY)) return fail(env, "The reviewed read-only replacement target changed.");
    struct RenameInfo { DWORD flags; HANDLE root; DWORD length; WCHAR name[1]; };
    static_assert(offsetof(RenameInfo, name) == offsetof(FILE_RENAME_INFO, FileName));
    constexpr DWORD replaceExisting = 0x00000001, ignoreReadonly = 0x00000040;
    const auto bytes = target.size() * sizeof(wchar_t);
    std::vector<unsigned char> buffer(offsetof(RenameInfo, name) + bytes + sizeof(wchar_t), 0);
    auto* rename = reinterpret_cast<RenameInfo*>(buffer.data());
    rename->flags = replaceExisting | ignoreReadonly;
    rename->root = nullptr;
    rename->length = static_cast<DWORD>(bytes);
    std::memcpy(buffer.data() + offsetof(RenameInfo, name), target.data(), bytes);
    if (!SetFileInformationByHandle(file.value, FileRenameInfoEx, rename, static_cast<DWORD>(buffer.size()))) return fail(env, ("Atomic private Windows replacement failed (Windows error " + std::to_string(GetLastError()) + ").").c_str());
  } catch (...) { return fail(env, "Atomic private Windows replacement failed."); }
  napi_value result; napi_get_undefined(env, &result); return result;
}

napi_value start(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value argv[3]; std::wstring name; std::string requestSuffix, replySuffix;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3 || !wideArg(env, argv[0], name) || !pipeName(name) ||
      !stringArg(env, argv[1], requestSuffix) || !stringArg(env, argv[2], replySuffix) ||
      requestSuffix.size() + sizeof(kNoncePrefix) - 1 + 32 > kFrame || replySuffix.size() + sizeof(kNoncePrefix) - 1 + 32 > kFrame) return fail(env, "Invalid Windows attachment launch frame.");
  try {
    auto broker = std::make_unique<Broker>(std::move(requestSuffix), std::move(replySuffix));
    std::string diagnostic;
    if (!broker->start(name, diagnostic)) return fail(env, ("The private Windows attachment pipe is already in use or its ACL cannot be verified. " + diagnostic).c_str());
    napi_value result;
    if (napi_create_external(env, broker.get(), [](napi_env, void* data, void*) { delete static_cast<Broker*>(data); }, nullptr, &result) != napi_ok) return fail(env, "Could not retain the Windows attachment pipe.");
    broker.release(); return result;
  } catch (...) { return fail(env, "The private Windows attachment pipe could not be started."); }
}
napi_value close(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1]; void* raw = nullptr;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 || napi_get_value_external(env, argv[0], &raw) != napi_ok || !raw) return fail(env, "Invalid Windows attachment broker.");
  static_cast<Broker*>(raw)->close(); napi_value result; napi_get_undefined(env, &result); return result;
}
using Cancellation = std::shared_ptr<Handle>;
napi_value createCancellation(napi_env env, napi_callback_info) {
  try {
    auto state = std::make_unique<Cancellation>(std::make_shared<Handle>(CreateEventW(nullptr, TRUE, FALSE, nullptr)));
    if (!**state) return fail(env, "Could not allocate Windows attachment cancellation.");
    napi_value result;
    if (napi_create_external(env, state.get(), [](napi_env, void* data, void*) { delete static_cast<Cancellation*>(data); }, nullptr, &result) != napi_ok) return fail(env, "Could not retain Windows attachment cancellation.");
    state.release(); return result;
  } catch (...) { return fail(env, "Could not allocate Windows attachment cancellation."); }
}
napi_value cancel(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1]; void* raw = nullptr;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 || napi_get_value_external(env, argv[0], &raw) != napi_ok || !raw) return fail(env, "Invalid Windows attachment cancellation.");
  SetEvent((*static_cast<Cancellation*>(raw))->value);
  napi_value result; napi_get_undefined(env, &result); return result;
}
struct Request { std::wstring name; DWORD pid = 0; std::string frame, reply, diagnostic; ULONGLONG deadline = 0; Cancellation cancellation; napi_async_work work{}; napi_deferred deferred{}; };
napi_value request(napi_env env, napi_callback_info info) {
  size_t argc = 4; napi_value argv[4]; auto task = std::make_unique<Request>(); uint32_t pid = 0;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || (argc != 3 && argc != 4) || !wideArg(env, argv[0], task->name) || !pipeName(task->name) ||
      napi_get_value_uint32(env, argv[1], &pid) != napi_ok || !pid || !stringArg(env, argv[2], task->frame)) return fail(env, "Invalid Windows attachment request.");
  try {
    if (argc == 4) {
      void* raw = nullptr;
      if (napi_get_value_external(env, argv[3], &raw) != napi_ok || !raw) return fail(env, "Invalid Windows attachment cancellation.");
      task->cancellation = *static_cast<Cancellation*>(raw);
    } else task->cancellation = std::make_shared<Handle>(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  } catch (...) { return fail(env, "Could not allocate Windows attachment cancellation."); }
  if (!*task->cancellation) return fail(env, "Could not allocate Windows attachment cancellation.");
  task->pid = pid; task->deadline = GetTickCount64() + kTimeout;
  napi_value promise, label;
  if (napi_create_promise(env, &task->deferred, &promise) != napi_ok || napi_create_string_utf8(env, "Windows private attachment", NAPI_AUTO_LENGTH, &label) != napi_ok ||
      napi_create_async_work(env, nullptr, label, [](napi_env, void* data) {
        auto* task = static_cast<Request*>(data);
        try { task->reply = exchange(task->name, task->pid, task->frame, task->deadline, task->cancellation->value, task->diagnostic); } catch (...) {}
      }, [](napi_env env, napi_status status, void* data) {
        std::unique_ptr<Request> task(static_cast<Request*>(data)); napi_value value;
        if (status == napi_ok && !task->reply.empty() && napi_create_string_utf8(env, task->reply.data(), task->reply.size(), &value) == napi_ok) {
          napi_resolve_deferred(env, task->deferred, value);
          SecureZeroMemory(task->reply.data(), task->reply.size());
        } else {
          const std::string detail = "Private Windows attachment credential, ACL or launch identity verification failed. " + task->diagnostic;
          napi_value message; napi_create_string_utf8(env, detail.c_str(), detail.size(), &message);
          napi_create_error(env, nullptr, message, &value); napi_reject_deferred(env, task->deferred, value);
        }
        napi_delete_async_work(env, task->work);
      }, task.get(), &task->work) != napi_ok) return fail(env, "Could not create Windows attachment request.");
  if (napi_queue_async_work(env, task->work) != napi_ok) { napi_delete_async_work(env, task->work); return fail(env, "Could not queue Windows attachment request."); }
  task.release(); return promise;
}
}  // namespace

NAPI_MODULE_INIT() {
  napi_value digest, archiveDigest;
  if (napi_create_string_utf8(env, ACP_NODE_SHA256, NAPI_AUTO_LENGTH, &digest) != napi_ok) return nullptr;
  if (napi_create_string_utf8(env, ACP_ARCHIVE_SHA256, NAPI_AUTO_LENGTH, &archiveDigest) != napi_ok) return nullptr;
  napi_property_descriptor properties[] = {
    {"offlineNodeSha256", nullptr, nullptr, nullptr, nullptr, digest, napi_default, nullptr},
    {"offlineArchiveSha256", nullptr, nullptr, nullptr, nullptr, archiveDigest, napi_default, nullptr},
    {"createAcpProfile", nullptr, createAcpProfile, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"closeAcpProfile", nullptr, closeAcpProfile, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"runOfflineAcp", nullptr, runOfflineAcp, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"verifyPath", nullptr, verify, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"worktreeDirectory", nullptr, worktreeDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"reviewedMode", nullptr, reviewedMode, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createReviewedFile", nullptr, createReviewedFile, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createDirectory", nullptr, createDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"replaceReadonlyFile", nullptr, replaceReadonlyFile, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"startBroker", nullptr, start, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"closeBroker", nullptr, close, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"request", nullptr, request, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createCancellation", nullptr, createCancellation, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"cancel", nullptr, cancel, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
  return exports;
}
