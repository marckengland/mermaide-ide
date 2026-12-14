# Windows arm64 checks in a UTM VM

`npm run check:windows` runs `npm ci` and `npm run check` for the commit at HEAD in a Windows 11 arm64 VM on your Mac, over SSH. It's the evidence for "Windows arm64 (UTM VM, check:windows)" in a task's Status line (`.kiro/steering/verification.md`). The VM is optional: macOS is the target platform for now, a task's Windows gap goes to the Platform backlog at the end of `.kiro/specs/mermaide-ide/tasks.md`, and a run here is extra evidence, not a requirement. Setting up the VM is a one-time job: the Windows install needs your clicks, and `scripts/windows-vm/provision.ps1` does the rest.

Install the tools once: `brew install --cask utm crystalfetch`.

1. **Get the ISO.** Open CrystalFetch, and pick Windows 11, arm64, English (United States). Save the ISO it builds from Microsoft's download files.
2. **Create the VM.** In UTM: Create a New Virtual Machine > Virtualize > Windows. Pick the ISO, and leave "Install drivers and SPICE tools" checked. Give it 8 GB of memory, 4 CPU cores, and an 80 GB disk. Under Network, use Shared Network (the default). Start it and install Windows.
3. **Skip the Microsoft account** if setup asks for one. Press Shift+F10, run `OOBE\BYPASSNRO`, and after the restart choose "I don't have internet" (on builds where that script is gone, run `start ms-cxh:localonly` instead). Create a local account named `mermaide` (it's an admin). Windows doesn't need activating.
4. **Install the guest tools** if UTM didn't: in the VM, run `spice-guest-tools` from the UTM tools drive, then restart. This gives you the display driver, networking, and a shared clipboard.
5. **Make the SSH key** on the Mac:
   ```sh
   ssh-keygen -t ed25519 -f ~/.ssh/mermaide_win -N ''
   ```
6. **Provision the VM.** Serve the script and the public key to the VM from the Mac (192.168.64.1 is the Mac on UTM's Shared Network; stop the server with Ctrl+C afterwards):
   ```sh
   mkdir -p /tmp/mermaide-win && cp scripts/windows-vm/provision.ps1 ~/.ssh/mermaide_win.pub /tmp/mermaide-win/
   python3 -m http.server 8000 --bind 192.168.64.1 --directory /tmp/mermaide-win
   ```
   In the VM, open PowerShell as administrator and run:
   ```powershell
   cd $env:TEMP
   iwr http://192.168.64.1:8000/provision.ps1 -OutFile provision.ps1 -UseBasicParsing
   iwr http://192.168.64.1:8000/mermaide_win.pub -OutFile mermaide_win.pub -UseBasicParsing
   powershell -ExecutionPolicy Bypass -File .\provision.ps1 -PublicKeyFile .\mermaide_win.pub
   ```
   It installs and starts OpenSSH Server (PowerShell as its shell, port 22 open on the Private profile only, the network set to Private), adds the key, installs Git for Windows 2.55.0.5 arm64 (winget) and Node 24.21.0 arm64 (the nodejs.org MSI, checked against its SHA-256; winget has no 24.21.0), sets `core.autocrlf false` and `core.longpaths true` and Windows long paths, turns off sleep, and prints the VM's IP. Running it again is safe. No Build Tools or Python are needed: every native dependency ships a win32-arm64 prebuild.
7. **Point check:windows at the VM**, e.g. in `~/.zshrc`, with the IP provision.ps1 printed:
   ```sh
   export MERMAIDE_WIN_HOST=mermaide@192.168.64.5
   export MERMAIDE_WIN_KEY=~/.ssh/mermaide_win   # the default
   ```
8. **Run it**, with the VM running and everything committed:
   ```sh
   npm run check:windows
   ```
   It refuses to run with uncommitted changes (other than `.kiro/specs/mermaide-ide/tasks.meta.json`), since the evidence names a commit. It bundles HEAD, fetches it into `C:\mermaide-check\repo` on the VM, checks the commit out detached, and runs `npm ci` and `npm run check` with `MERMAIDE_TEST=1` and `MERMAIDE_KEYCHAIN=memory`. The output streams to your terminal and to `/tmp/mermaide-check-windows-<commit>-<time>.log`. After 45 minutes the run is killed on the VM. It exits with the VM's exit code and ends with a line naming the commit, "Windows arm64 (UTM VM, check:windows)", and the step and test counts; quote that line in the task's Status.

Windows x64 stays "unverified": this VM is arm64, and nothing here runs x64 Windows.
