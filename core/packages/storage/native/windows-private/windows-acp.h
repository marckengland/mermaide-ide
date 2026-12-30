// Included in windows-private.cc's anonymous namespace. This synchronous entry
// runs only in the trusted ACP guardian. Never run vendor code in that process.
struct PackageSid {
  PSID value = nullptr;
  ~PackageSid() { if (value) FreeSid(value); }
};
std::wstring acpProfileName(const std::wstring& root) {
  const auto leaf = root.substr(root.find_last_of(L'\\') + 1);
  if (leaf.size() != 36 || leaf.find_first_not_of(L"0123456789abcdef-") != std::wstring::npos || root.size() > 230)
    return {};
  return L"Mermaide.Acp." + leaf;
}

// A SID by itself is not a registered AppContainer. Core owns the one-use
// profile so that killing the guardian cannot leave a reusable profile behind.
struct AcpProfile {
  std::wstring name;
  bool close() {
    if (name.empty()) return true;
    if (FAILED(DeleteAppContainerProfile(name.c_str()))) return false;
    name.clear();
    return true;
  }
  ~AcpProfile() { close(); }
};
constexpr napi_type_tag acpProfileTag{0x7843f88328514cf2ULL, 0xa3a7560ae470955dULL};
napi_value createAcpProfile(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1]; std::wstring root;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 ||
      !wideArg(env, argv[0], root)) return fail(env, "Invalid ACP profile request.");
  try {
    auto name = acpProfileName(root);
    if (name.empty() || !privatePath(root, true, true)) return fail(env, "Invalid ACP profile root.");
    auto profile = std::make_unique<AcpProfile>();
    PackageSid sid;
    const HRESULT status = CreateAppContainerProfile(name.c_str(), L"Mermaide offline ACP",
        L"Temporary offline ACP process", nullptr, 0, &sid.value);
    if (FAILED(status)) return fail(env, ("ACP profile registration (Windows error " + std::to_string(HRESULT_CODE(status)) + ")").c_str());
    profile->name.swap(name);
    napi_value result;
    if (napi_create_external(env, profile.get(), [](napi_env, void* data, void*) { delete static_cast<AcpProfile*>(data); },
        nullptr, &result) != napi_ok) return fail(env, "Could not retain the ACP profile.");
    profile.release();
    if (napi_type_tag_object(env, result, &acpProfileTag) != napi_ok) return fail(env, "Could not identify the ACP profile.");
    return result;
  } catch (...) { return fail(env, "Could not register the ACP profile."); }
}
napi_value closeAcpProfile(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1]; void* raw = nullptr; bool tagged = false;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_check_object_type_tag(env, argv[0], &acpProfileTag, &tagged) != napi_ok || !tagged ||
      napi_get_value_external(env, argv[0], &raw) != napi_ok || !raw) return fail(env, "Invalid ACP profile.");
  if (!static_cast<AcpProfile*>(raw)->close()) return fail(env, "Could not remove the offline ACP profile.");
  napi_value result; napi_get_undefined(env, &result); return result;
}
struct AcpAttributes {
  LPPROC_THREAD_ATTRIBUTE_LIST list = nullptr;
  ~AcpAttributes() { if (list) DeleteProcThreadAttributeList(list); }
};

// USER32 is initialized even by a console-only Node process. A service
// runner's default desktop is inaccessible to an LPAC. Never open up that
// desktop or WinSta0: make a unique, invisible station in the guardian.
struct AcpDesktop {
  HWINSTA original = nullptr;
  HWINSTA station = nullptr;
  HDESK desktop = nullptr;
  HWINSTA peerStation = nullptr;
  HDESK peerDesktop = nullptr;
  std::wstring path;
  ~AcpDesktop() {
    if (original && station) SetProcessWindowStation(original);
    if (peerDesktop) CloseDesktop(peerDesktop);
    if (peerStation) CloseWindowStation(peerStation);
    if (desktop) CloseDesktop(desktop);
    if (station) CloseWindowStation(station);
  }
  // Apply and read back the low mandatory label by handle. A label inferred
  // from the creating guardian's token would be medium, blocking USER32.
  static bool protect(HANDLE object, PSECURITY_DESCRIPTOR source, std::string* diagnostic) {
    PACL dacl = nullptr, label = nullptr;
    BOOL present = FALSE, defaulted = FALSE;
    if (!GetSecurityDescriptorDacl(source, &present, &dacl, &defaulted) || !present || !dacl ||
        !GetSecurityDescriptorSacl(source, &present, &label, &defaulted) || !present || !label)
      return refused(diagnostic, "ACP desktop ACL");
    DWORD status = SetSecurityInfo(object, SE_WINDOW_OBJECT, DACL_SECURITY_INFORMATION |
        PROTECTED_DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION, nullptr, nullptr, dacl, label);
    if (status != ERROR_SUCCESS) return refused(diagnostic, "ACP desktop protection", status);
    PSECURITY_DESCRIPTOR raw = nullptr;
    PACL actual = nullptr, mandatory = nullptr;
    status = GetSecurityInfo(object, SE_WINDOW_OBJECT, DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
        nullptr, nullptr, &actual, &mandatory, &raw);
    Local sd(raw);
    if (status != ERROR_SUCCESS) return refused(diagnostic, "ACP desktop verification", status);
    if (!actual || !mandatory || actual->AceCount != dacl->AceCount || mandatory->AceCount != 1)
      return refused(diagnostic, "ACP desktop security mismatch");
    for (DWORD i = 0; i < dacl->AceCount; ++i) {
      void *expected = nullptr, *found = nullptr;
      if (!GetAce(dacl, i, &expected) || !GetAce(actual, i, &found) ||
          static_cast<ACE_HEADER*>(found)->AceSize != static_cast<ACE_HEADER*>(expected)->AceSize ||
          std::memcmp(expected, found, static_cast<ACE_HEADER*>(expected)->AceSize) != 0)
        return refused(diagnostic, "ACP desktop grant mismatch");
    }
    void* ace = nullptr;
    if (!GetAce(mandatory, 0, &ace) || static_cast<ACE_HEADER*>(ace)->AceType != SYSTEM_MANDATORY_LABEL_ACE_TYPE)
      return refused(diagnostic, "ACP desktop label");
    auto* low = static_cast<SYSTEM_MANDATORY_LABEL_ACE*>(ace);
    if (!(low->Mask & SYSTEM_MANDATORY_LABEL_NO_WRITE_UP) || !IsWellKnownSid(&low->SidStart, WinLowLabelSid))
      return refused(diagnostic, "ACP desktop integrity");
    return true;
  }
  bool create(const std::wstring& name, const std::wstring& owner, const std::wstring& package, std::string* diagnostic) {
    const auto descriptor = [&](const wchar_t* guardian, const wchar_t* rights, Local& memory) {
      const auto sddl = std::wstring(L"D:P(A;;") + guardian + L";;;" + owner + L")(A;;" + rights + L";;;" + package + L")S:(ML;;NW;;;LW)";
      PSECURITY_DESCRIPTOR raw = nullptr;
      if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &raw, nullptr)) return false;
      memory.reset(raw);
      return true;
    };
    Local stationSd, desktopSd;
    // USER32 needs the station read group, local atoms and the station's
    // clipboard. These exist only on the new invisible station. Never grant
    // access to WinSta0, exit, hooks, journaling or desktop switching.
    constexpr DWORD privateStation = READ_CONTROL | WINSTA_ENUMDESKTOPS | WINSTA_ENUMERATE |
        WINSTA_READATTRIBUTES | WINSTA_READSCREEN | WINSTA_ACCESSGLOBALATOMS | WINSTA_ACCESSCLIPBOARD;
    constexpr DWORD privateDesktop = READ_CONTROL | DESKTOP_CREATEWINDOW | DESKTOP_CREATEMENU |
        DESKTOP_ENUMERATE | DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS;
    static_assert(privateStation == 0x20327 && privateDesktop == 0x200c7);
    if (!descriptor(L"0xf037f", L"0x20327", stationSd) || !descriptor(L"0xf01ff", L"0x200c7", desktopSd))
      return refused(diagnostic, "ACP desktop descriptor", GetLastError());
    SECURITY_ATTRIBUTES sa{sizeof(SECURITY_ATTRIBUTES), stationSd.get(), FALSE};
    original = GetProcessWindowStation();
    if (!original) return refused(diagnostic, "ACP station identity", GetLastError());
    station = CreateWindowStationW(name.c_str(), CWF_CREATE_ONLY, WINSTA_ALL_ACCESS | READ_CONTROL | WRITE_DAC | WRITE_OWNER, &sa);
    if (!station || station == original) return refused(diagnostic, "ACP station creation", GetLastError());
    USEROBJECTFLAGS flags{};
    DWORD bytes = 0;
    if (!GetUserObjectInformationW(station, UOI_FLAGS, &flags, sizeof(flags), &bytes) ||
        flags.fInherit || (flags.dwFlags & WSF_VISIBLE)) return refused(diagnostic, "ACP station visibility");
    if (!protect(station, stationSd.get(), diagnostic)) return false;
    if (!SetProcessWindowStation(station)) return refused(diagnostic, "ACP station assignment", GetLastError());
    sa.lpSecurityDescriptor = desktopSd.get();
    desktop = CreateDesktopW(L"Default", nullptr, nullptr, 0, DESKTOP_CREATEWINDOW | DESKTOP_READOBJECTS |
        DESKTOP_WRITEOBJECTS | READ_CONTROL | WRITE_DAC | WRITE_OWNER, &sa);
    if (!desktop) return refused(diagnostic, "ACP desktop creation", GetLastError());
    if (!protect(desktop, desktopSd.get(), diagnostic)) return false;
    // USER32 selects inherited objects before resolving lpDesktop by name.
    // Reopen only our two private objects at the exact package rights above,
    // without the guardian's WRITE_DAC/WRITE_OWNER handles. The explicit
    // handle list excludes the original station, IPC channel and job.
    peerStation = OpenWindowStationW(name.c_str(), TRUE, privateStation);
    if (!peerStation || peerStation == original || peerStation == station ||
        !GetUserObjectInformationW(peerStation, UOI_FLAGS, &flags, sizeof(flags), &bytes) ||
        !flags.fInherit || (flags.dwFlags & WSF_VISIBLE)) return refused(diagnostic, "ACP private station handle", GetLastError());
    if (GetProcessWindowStation() != station) return refused(diagnostic, "ACP station changed");
    peerDesktop = OpenDesktopW(L"Default", 0, TRUE, privateDesktop);
    if (!peerDesktop || peerDesktop == desktop ||
        !GetUserObjectInformationW(peerDesktop, UOI_FLAGS, &flags, sizeof(flags), &bytes) ||
        !flags.fInherit || flags.dwFlags != 0)
      return refused(diagnostic, "ACP private desktop handle", GetLastError());
    path = name + L"\\Default";
    return true;
  }
};

bool acpGrant(const std::wstring& path, bool directory, bool writable, const std::wstring& owner,
              const std::wstring& package, std::string* diagnostic) {
  if (!privatePath(path, directory, true, diagnostic)) return false;
  // No inheritance from the host. Only work permits creating files (no subdirectories,
  // deletion of work, DACL changes, or writes to the executable or entry point).
  std::wstring sddl = L"D:P(A;OICI;FA;;;" + owner + L")(A;;FRFX;;;" + package + L")";
  if (writable) sddl += L"(A;;0x2;;;" + package + L")(A;OIIO;FRFW;;;" + package + L")S:(ML;OICI;NW;;;LW)";
  PSECURITY_DESCRIPTOR raw = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &raw, nullptr))
    return refused(diagnostic, "ACP descriptor", GetLastError());
  Local sd(raw);
  Handle file(CreateFileW((L"\\\\?\\" + path).c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES | WRITE_DAC | (writable ? WRITE_OWNER : 0),
      FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr));
  BY_HANDLE_FILE_INFORMATION info{};
  if (!file || !GetFileInformationByHandle(file.value, &info) || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
      (!directory && info.nNumberOfLinks != 1)) return refused(diagnostic, "ACP object", GetLastError());
  // Resolve the final name as the guardian, before granting the package access.
  // The child cannot inspect the user's private ancestor directories.
  const std::wstring expected = L"\\\\?\\" + path;
  std::vector<wchar_t> actual(expected.size() + 1);
  if (GetFinalPathNameByHandleW(file.value, actual.data(), static_cast<DWORD>(actual.size()),
      FILE_NAME_NORMALIZED | VOLUME_NAME_DOS) != expected.size() || expected != actual.data())
    return refused(diagnostic, "ACP canonical path");
  PACL acl = nullptr, label = nullptr;
  BOOL present = FALSE, defaulted = FALSE;
  if (!GetSecurityDescriptorDacl(sd.get(), &present, &acl, &defaulted) || !present || !acl ||
      (writable && (!GetSecurityDescriptorSacl(sd.get(), &present, &label, &defaulted) || !present || !label)))
    return refused(diagnostic, "ACP descriptor contents");
  const DWORD status = SetSecurityInfo(file.value, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION |
      PROTECTED_DACL_SECURITY_INFORMATION | (writable ? LABEL_SECURITY_INFORMATION : 0), nullptr, nullptr, acl, label);
  if (status != ERROR_SUCCESS) return refused(diagnostic, "ACP ACL", status);
  return true;
}

// Query the suspended child's effective access. Each descriptor grants the
// same bit to Everyone on the user side. Only the package-side grant changes.
// An API error must never count as a successful denial.
bool acpAccess(HANDLE token, const std::wstring& principal, bool expected) {
  const std::wstring sddl = L"O:SYG:SYD:P(A;;0x1;;;WD)(A;;0x1;;;" + principal + L")";
  PSECURITY_DESCRIPTOR raw = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &raw, nullptr)) return false;
  Local descriptor(raw);
  GENERIC_MAPPING mapping{FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_GENERIC_EXECUTE, FILE_ALL_ACCESS};
  alignas(PRIVILEGE_SET) unsigned char buffer[4096]{};
  DWORD bytes = sizeof(buffer), granted = 0;
  BOOL allowed = FALSE;
  if (!AccessCheck(raw, token, FILE_READ_DATA, &mapping, reinterpret_cast<PRIVILEGE_SET*>(buffer),
                   &bytes, &granted, &allowed)) return false;
  return expected ? allowed && granted == FILE_READ_DATA : !allowed && granted == 0;
}

bool verifyPackageAccess(HANDLE token, const std::wstring& package, std::string* diagnostic) {
  // Some Windows builds reject token class 46 in user mode. Never accept
  // an explicit negative result or infer isolation from that error. Require
  // independent positive and negative controls against the real token on every build.
  DWORD size = 0, flag = 0;
  if (GetTokenInformation(token, TokenIsLessPrivilegedAppContainer, &flag, sizeof(flag), &size)) {
    if (size != sizeof(flag) || flag != 1) return refused(diagnostic, "ACP container opt out");
  } else if (GetLastError() != ERROR_INVALID_PARAMETER) return refused(diagnostic, "ACP container query", GetLastError());
  HANDLE copy = nullptr;
  if (!DuplicateToken(token, SecurityIdentification, &copy)) return refused(diagnostic, "ACP token copy", GetLastError());
  Handle inspection(copy);
  if (!acpAccess(copy, package, true)) return refused(diagnostic, "ACP private grant");
  if (!acpAccess(copy, L"S-1-15-2-2", true)) return refused(diagnostic, "ACP restricted grant");
  if (!acpAccess(copy, L"S-1-15-2-1", false)) return refused(diagnostic, "ACP broad grant");
  return true;
}

bool verifiedOfflineProcess(HANDLE process, PSID sid, const std::wstring& package, HANDLE job, std::string* diagnostic) {
  BOOL member = FALSE;
  if (!IsProcessInJob(process, job, &member) || !member) return refused(diagnostic, "ACP job membership");
  HANDLE raw = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY | TOKEN_DUPLICATE, &raw)) return refused(diagnostic, "ACP token", GetLastError());
  Handle token(raw);
  DWORD size = 0, flag = 0;
  if (!GetTokenInformation(token.value, TokenIsAppContainer, &flag, sizeof(flag), &size) || flag != 1)
    return refused(diagnostic, "ACP app container");
  alignas(TOKEN_GROUPS) unsigned char buffer[4096]{};
  if (!GetTokenInformation(token.value, TokenAppContainerSid, buffer, sizeof(buffer), &size))
    return refused(diagnostic, "ACP package query", GetLastError());
  PSID actual = reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(buffer)->TokenAppContainer;
  if (!actual || !EqualSid(actual, sid)) return refused(diagnostic, "ACP package mismatch");
  if (!GetTokenInformation(token.value, TokenCapabilities, buffer, sizeof(buffer), &size) ||
      reinterpret_cast<TOKEN_GROUPS*>(buffer)->GroupCount != 0) return refused(diagnostic, "ACP capabilities");
  if (!GetTokenInformation(token.value, TokenIntegrityLevel, buffer, sizeof(buffer), &size))
    return refused(diagnostic, "ACP integrity query", GetLastError());
  PSID integrity = reinterpret_cast<TOKEN_MANDATORY_LABEL*>(buffer)->Label.Sid;
  if (!integrity || !IsValidSid(integrity) || !*GetSidSubAuthorityCount(integrity) ||
      *GetSidSubAuthority(integrity, *GetSidSubAuthorityCount(integrity) - 1) > SECURITY_MANDATORY_LOW_RID)
    return refused(diagnostic, "ACP integrity");
  if (!verifyPackageAccess(token.value, package, diagnostic)) return false;
  PROCESS_MITIGATION_CHILD_PROCESS_POLICY children{};
  if (!GetProcessMitigationPolicy(process, ProcessChildProcessPolicy, &children, sizeof(children)))
    return refused(diagnostic, "ACP child query", GetLastError());
  if (!children.NoChildProcessCreation || children.AllowSecureProcessCreation) return refused(diagnostic, "ACP child policy");
  return true;
}

bool offlineAcp(const std::wstring& root, DWORD ownerPid, std::string* diagnostic) {
  const auto name = acpProfileName(root);
  if (name.empty()) return refused(diagnostic, "Invalid ACP staging root");
  Identity self, parent;
  Handle owner(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, ownerPid));
  if (!owner) return refused(diagnostic, "ACP guardian owner handle", GetLastError());
  if (!identity(GetCurrentProcess(), self)) return refused(diagnostic, "ACP guardian identity");
  if (!identity(owner.value, parent)) return refused(diagnostic, "ACP guardian parent identity");
  if (!sameIdentity(self, parent)) return refused(diagnostic, "ACP guardian owner mismatch");
  // Core refuses pre-existing profiles. No shared SID, loopback exception or capabilities.
  PackageSid package;
  if (FAILED(DeriveAppContainerSidFromAppContainerName(name.c_str(), &package.value)))
    return refused(diagnostic, "ACP package SID");
  LPWSTR userText = nullptr, packageText = nullptr;
  if (!ConvertSidToStringSidW(self.sid.data(), &userText)) return refused(diagnostic, "ACP owner SID");
  Local userMemory(userText);
  if (!ConvertSidToStringSidW(package.value, &packageText)) return refused(diagnostic, "ACP package identity");
  Local packageMemory(packageText);
  const auto exe = root + L"\\node.exe", entry = root + L"\\peer.mjs", work = root + L"\\work";
  if (!acpGrant(exe, false, false, userText, packageText, diagnostic) ||
      !acpGrant(entry, false, false, userText, packageText, diagnostic) ||
      !acpGrant(work, true, true, userText, packageText, diagnostic) ||
      !acpGrant(root, true, false, userText, packageText, diagnostic)) return false;

  AcpDesktop desktop;
  if (!desktop.create(name, userText, packageText, diagnostic)) return false;
  Handle job(CreateJobObjectW(nullptr, nullptr));
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_PROCESS_MEMORY;
  limits.BasicLimitInformation.ActiveProcessLimit = 1;
  limits.ProcessMemoryLimit = 512ULL * 1024 * 1024;
  if (!job || !SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
    return refused(diagnostic, "ACP job", GetLastError());

  Handle streams[3]; HANDLE handles[5]{nullptr, nullptr, nullptr, desktop.peerStation, desktop.peerDesktop};
  const DWORD ids[] = {STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE};
  for (int i = 0; i < 3; ++i) {
    HANDLE source = GetStdHandle(ids[i]);
    if (GetFileType(source) != FILE_TYPE_PIPE ||
        !DuplicateHandle(GetCurrentProcess(), source, GetCurrentProcess(), &streams[i].value, 0, TRUE, DUPLICATE_SAME_ACCESS))
      return refused(diagnostic, "ACP stdio", GetLastError());
    handles[i] = streams[i].value;
  }
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(nullptr, 5, 0, &bytes);
  std::vector<unsigned char> storage(bytes);
  AcpAttributes attributes;
  auto list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
  if (!bytes || !InitializeProcThreadAttributeList(list, 5, 0, &bytes)) return refused(diagnostic, "ACP attributes", GetLastError());
  attributes.list = list;
  SECURITY_CAPABILITIES caps{};
  caps.AppContainerSid = package.value;
  DWORD optOut = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT, restricted = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
  if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps, sizeof(caps), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY, &optOut, sizeof(optOut), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY, &restricted, sizeof(restricted), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &job.value, sizeof(HANDLE), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, sizeof(handles), nullptr, nullptr))
    return refused(diagnostic, "ACP launch policy", GetLastError());

  wchar_t windows[MAX_PATH]{};
  UINT count = GetSystemWindowsDirectoryW(windows, MAX_PATH);
  if (!count || count >= MAX_PATH) return refused(diagnostic, "ACP system root");
  // CreateProcessW resolves the registered profile using the *caller's*
  // LOCALAPPDATA. A scrubbed guardian has no USERPROFILE for expanding shell
  // folders. Resolve it from our verified token, never the caller's environment.
  // The child receives only the separate explicit environment below.
  HANDLE rawToken = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE, &rawToken))
    return refused(diagnostic, "ACP guardian token", GetLastError());
  Handle token(rawToken);
  DWORD length = 0;
  GetUserProfileDirectoryW(token.value, nullptr, &length);
  if (!length || length > 32768) return refused(diagnostic, "ACP guardian profile size");
  std::vector<wchar_t> profile(length);
  if (!GetUserProfileDirectoryW(token.value, profile.data(), &length) || !localPath(profile.data()) ||
      !SetEnvironmentVariableW(L"USERPROFILE", profile.data()))
    return refused(diagnostic, "ACP guardian profile", GetLastError());
  HANDLE rawUser = nullptr;
  if (!DuplicateToken(token.value, SecurityImpersonation, &rawUser))
    return refused(diagnostic, "ACP guardian user", GetLastError());
  Handle user(rawUser);
  PWSTR local = nullptr;
  HRESULT folder = SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_DEFAULT, user.value, &local);
  if (FAILED(folder)) {
    CoTaskMemFree(local);
    return refused(diagnostic, "ACP guardian folder", static_cast<DWORD>(folder));
  }
  const bool ready = local && *local && SetEnvironmentVariableW(L"LOCALAPPDATA", local);
  CoTaskMemFree(local);
  if (!ready || !SetEnvironmentVariableW(L"TEMP", work.c_str()) || !SetEnvironmentVariableW(L"TMP", work.c_str()))
    return refused(diagnostic, "ACP guardian environment", GetLastError());
  std::wstring env;
  for (const auto& value : {L"APPDATA=" + work, L"LOCALAPPDATA=" + work,
       std::wstring(L"SystemDrive=") + windows[0] + L':', std::wstring(L"SystemRoot=") + windows,
       L"TEMP=" + work, L"TMP=" + work}) {
    env.append(value);
    env.push_back(L'\0');
  }
  // Only the fixed, unlinked and handle-verified main module uses its literal
  // path. Node's JS realpath walks inaccessible ancestors even on a direct file.
  std::wstring command = L"\"" + exe + L"\" --permission --preserve-symlinks-main \"--allow-fs-read=" + entry + L"\" \"--allow-fs-read=" +
    work + L"\" \"--allow-fs-write=" + work + L"\" \"" + entry + L"\"";
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.lpDesktop = desktop.path.data();
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = handles[0];
  startup.StartupInfo.hStdOutput = handles[1];
  startup.StartupInfo.hStdError = handles[2];
  startup.lpAttributeList = list;
  PROCESS_INFORMATION pi{};
  // CREATE_NO_WINDOW still initializes a console on Windows service runners.
  // A stdio-only ACP peer needs no console. DETACHED_PROCESS leaves the three
  // explicit pipes intact and does not detach the peer from the enclosing job.
  if (!CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, TRUE,
      CREATE_SUSPENDED | DETACHED_PROCESS | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
      env.data(), work.c_str(), &startup.StartupInfo, &pi)) return refused(diagnostic, "ACP process", GetLastError());
  Handle process(pi.hProcess), thread(pi.hThread);
  // Atomically job-bound at creation. Every error closes the only job handle.
  if (!verifiedOfflineProcess(process.value, package.value, packageText, job.value, diagnostic)) return false;
  if (WaitForSingleObject(owner.value, 0) != WAIT_TIMEOUT || ResumeThread(thread.value) != 1)
    return refused(diagnostic, "ACP resume", GetLastError());
  HANDLE waits[] = {process.value, owner.value};
  if (WaitForMultipleObjects(2, waits, FALSE, INFINITE) != WAIT_OBJECT_0) {
    job.reset();
    if (WaitForSingleObject(process.value, 5000) == WAIT_OBJECT_0 && WaitForSingleObject(owner.value, 0) == WAIT_OBJECT_0)
      DeleteAppContainerProfile(name.c_str());
    return refused(diagnostic, "ACP owner closed");
  }
  DWORD code = 0;
  if (!GetExitCodeProcess(process.value, &code) || code) return refused(diagnostic, "ACP process exit", code);
  return true;
}

napi_value runOfflineAcp(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2]; std::wstring root; uint32_t pid = 0;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      !wideArg(env, argv[0], root) || napi_get_value_uint32(env, argv[1], &pid) != napi_ok || !pid)
    return fail(env, "Invalid offline ACP request.");
  try {
    std::string diagnostic;
    if (!offlineAcp(root, pid, &diagnostic)) return fail(env, diagnostic.c_str());
  } catch (...) { return fail(env, "Offline ACP launch failed."); }
  napi_value result; napi_get_undefined(env, &result); return result;
}
