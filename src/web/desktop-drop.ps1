# Read-only Windows metadata worker. Stdin/stdout are one UTF-8 JSON object each. No profiles, command
# interpolation, shortcut resolution/tracking, arguments, or shell namespace enumeration.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false, $true)
$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$desktops = $request.desktops
if ($null -eq $desktops) {
    # Don't create or even verify a redirected folder until its local drive/path has been checked.
    $option = [Environment+SpecialFolderOption]::DoNotVerify
    $desktops = @([Environment]::GetFolderPath('DesktopDirectory', $option),
                  [Environment]::GetFolderPath('CommonDesktopDirectory', $option))
}

# FindFirstFile returns metadata *about* a reparse point, including its tag. IShellLinkW.GetPath with
# SLGP_RAWPATH reads the stored path without asking the shell to find a missing target. Neither needs elevation.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using System.Text.RegularExpressions;

public static class DesktopDrop {
    public class Spec { public string Name { get; set; } public long Size { get; set; } public long LastModified { get; set; } }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Data {
        public uint Attr, CLo, CHi, ALo, AHi, WLo, WHi, SizeHi, SizeLo, Tag, Reserved;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=14)] public string ShortName;
        public long Bytes { get { return ((long)SizeHi << 32) | SizeLo; } }
        // FILETIME (100 ns since 1601) -> integer Unix ms, like Chromium File.lastModified; never a fuzzy window.
        public long Millis { get { return (((long)WHi << 32) | WLo) / 10000 - 11644473600000L; } }
        public bool Matches(Spec s) { return Name == s.Name && Bytes == s.Size && Millis == s.LastModified; }
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindFirstFileW(string path, out Data data);
    [DllImport("kernel32.dll")] static extern bool FindClose(IntPtr h);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern uint QueryDosDeviceW(string drive, StringBuilder mapping, int length);
    static bool Node(string path, bool directory, out Data d) {
        var h = FindFirstFileW(path, out d);
        if (h == new IntPtr(-1)) return false;
        FindClose(h);
        // No devices, virtual/offline or recall-on-open/data entries. Allow locally available OneDrive cloud
        // tags, NOT name-surrogate reparse points (symlinks, junctions, mounts) or unknown filter drivers.
        return ((d.Attr & 0x10) != 0) == directory && (d.Attr & (0x40 | 0x10000 | 0x1000 | 0x40000 | 0x400000)) == 0 &&
            ((d.Attr & 0x400) == 0 || (d.Tag & 0xffff0fff) == 0x9000001a);
    }
    static readonly Regex Bad = new Regex(@"[\p{Cc}\p{Cf}\u2028\u2029<>:""/\\|?*]|[. ]\z|\A(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3]) *(?:\.|\z)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    static bool Local(string path, bool directory, out Data d) {
        d = new Data();
        if (String.IsNullOrEmpty(path) || path.Length > 4096 || !Regex.IsMatch(path, @"\A[A-Za-z]:\\")) return false;
        var parts = path.Substring(3).Split('\\');
        foreach (var part in parts) if (part.Length == 0 || part.Length > 255 || Bad.IsMatch(part)) return false;
        var root = path.Substring(0, 3);
        // Query the local DOS namespace first: no probing a redirected drive, or following a SUBST alias
        // that hides the components we need to check. Only ordinary fixed disk volumes qualify.
        var mapping = new StringBuilder(1024);
        if (QueryDosDeviceW(path.Substring(0, 2), mapping, mapping.Capacity) == 0 ||
            !Regex.IsMatch(mapping.ToString(), @"\A\\Device\\HarddiskVolume[0-9]+\z", RegexOptions.IgnoreCase) || new DriveInfo(root).DriveType != DriveType.Fixed) return false;
        for (int i = 0; i < parts.Length; i++) {
            root = Path.Combine(root, parts[i]);
            if (!Node(root, i < parts.Length - 1 || directory, out d)) return false;
        }
        return true;
    }
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")] class ShellLink {}
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ILink { [PreserveSig] int GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length, IntPtr data, uint flags); }
    static string RawTarget(string file) {
        ILink link = null;
        try {
            link = (ILink)new ShellLink();
            ((IPersistFile)link).Load(file, 0); // STGM_READ. Never call Resolve, inspect icons, or read arguments.
            var buf = new StringBuilder(32768);
            if (link.GetPath(buf, buf.Capacity, IntPtr.Zero, 4) != 0) return null; // SLGP_RAWPATH
            var raw = buf.ToString();
            return raw.StartsWith("%", StringComparison.Ordinal) ? Environment.ExpandEnvironmentVariables(raw) : raw;
        } catch (Exception) { return null; } // broken, unreadable or non-filesystem shortcut: exact .lnk still usable
        finally { if (link != null) Marshal.ReleaseComObject(link); }
    }
    static readonly Regex Program = new Regex(@"\.(exe|com|cmd|bat|msi)\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    static void Offer(Spec[] files, Data d, string source, string destination, string[] sources, string[] paths) {
        for (int i = 0; i < files.Length; i++) if (d.Matches(files[i])) {
            if (sources[i] == null) { sources[i] = source; paths[i] = destination; }
            else if (sources[i] != source) paths[i] = null; // sticky ambiguity; several links to ONE target are fine
        }
    }
    public static string[] Match(Spec[] files, string[] desktops) {
        var paths = new string[files.Length]; var sources = new string[files.Length];
        var names = new HashSet<string>(StringComparer.Ordinal);
        var apps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var f in files) { names.Add(f.Name); if (Program.IsMatch(f.Name)) apps.Add(f.Name); }
        int entries = 0, links = 0;
        foreach (var folder in new HashSet<string>(desktops, StringComparer.Ordinal)) {
            var desktop = (folder ?? "").TrimEnd('\\');
            Data d;
            if (!Local(desktop, true, out d)) continue;
            foreach (var file in Directory.EnumerateFileSystemEntries(desktop)) { // top level only; never join a visitor's name
                if (++entries > 1024) return new string[files.Length]; // truncated search cannot establish uniqueness
                var name = Path.GetFileName(file);
                bool lnk = name.EndsWith(".lnk", StringComparison.OrdinalIgnoreCase);
                if (!names.Contains(name) && !(lnk && apps.Count != 0)) continue;
                if (Bad.IsMatch(name) || !Node(file, false, out d)) continue;
                string target = null;
                bool exactLink = lnk && names.Contains(name) && Array.Exists(files, d.Matches);
                if (lnk && (apps.Count != 0 || exactLink)) {
                    if (++links > 64 || (apps.Count != 0 && d.Bytes > 256 * 1024)) return new string[files.Length];
                    var raw = d.Bytes <= 256 * 1024 ? RawTarget(file) : null;
                    if (!String.IsNullOrEmpty(raw) && Program.IsMatch(raw)) {
                        int leaf = raw.LastIndexOf('\\') + 1;
                        Data app;
                        if ((exactLink || apps.Contains(raw.Substring(leaf))) && Local(raw, false, out app) && Program.IsMatch(app.Name)) {
                            target = raw.Substring(0, leaf) + app.Name;
                            Offer(files, app, target, target, sources, paths);
                        }
                    }
                }
                Offer(files, d, file, target ?? file, sources, paths);
            }
        }
        return paths;
    }
}
'@
[string[]]$paths = [DesktopDrop]::Match([DesktopDrop+Spec[]]$request.files, [string[]]$desktops)
[Console]::Write((ConvertTo-Json -Compress -InputObject @{paths=$paths}))
