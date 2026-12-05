import 'dart:async';
import 'dart:convert';
import 'dart:io';
import '../logging/app_logger.dart';
import '../prerequisites/windows_checker_helper.dart';
import 'apple_device_database.dart';

class RecoveryQueryInfo {
  final String? cpid;
  final String? bdid;
  final String? ecid;
  final String? serialNumber;
  final String? model;
  final String? productType;
  final String? chipFamily;

  const RecoveryQueryInfo({
    this.cpid,
    this.bdid,
    this.ecid,
    this.serialNumber,
    this.model,
    this.productType,
    this.chipFamily,
  });
}

class IdeviceInfoResult {
  final String? productType;
  final String? productVersion;
  final String? uniqueDeviceId;
  final String? deviceName;
  final String? buildVersion;
  final String? serialNumber;
  final String? imei;
  final String? hardwareModel;
  final String? hardwarePlatform;
  final String? activationState;

  const IdeviceInfoResult({
    this.productType,
    this.productVersion,
    this.uniqueDeviceId,
    this.deviceName,
    this.buildVersion,
    this.serialNumber,
    this.imei,
    this.hardwareModel,
    this.hardwarePlatform,
    this.activationState,
  });
}

/// Optional external diagnostic tools wrapper (libirecovery & libimobiledevice).
/// Operates in a non-blocking, fail-safe manner. Never makes device pairing or
/// user trust a requirement.
class ExternalIdeviceTools {
  ExternalIdeviceTools._();

  static String? _cachedIrecoveryPath;
  static String? _cachedIdeviceinfoPath;
  static String? _cachedIdeviceIdPath;
  static bool _searched = false;

  /// Test injection hooks
  static Future<RecoveryQueryInfo?> Function()? mockRecoveryQueryProvider;
  static Future<IdeviceInfoResult?> Function()? mockIdeviceInfoProvider;

  static Future<void> _ensureResolved() async {
    if (_searched && _cachedIdeviceinfoPath != null && _cachedIrecoveryPath != null) {
      return;
    }
    _searched = true;

    if (!Platform.isWindows) return;

    _cachedIrecoveryPath ??=
        await WindowsCheckerHelper.findExecutableOnPath('irecovery.exe') ??
            WindowsCheckerHelper.findFirstExisting([
              r'%LOCALAPPDATA%\414Unlock\tools\irecovery.exe',
              r'%PROGRAMFILES%\414Unlock\tools\irecovery.exe',
              r'C:\Program Files (x86)\iRemoveTools\iRemove Tools\libs\irecovery.exe',
              r'C:\Program Files\iRemoveTools\iRemove Tools\libs\irecovery.exe',
              r'C:\Program Files\iRemoveTools\iRemove Tools (A12+ Edition)\irecovery.exe',
              r'C:\tools\irecovery.exe',
              r'C:\libirecovery\irecovery.exe',
            ]);

    _cachedIdeviceinfoPath ??=
        await WindowsCheckerHelper.findExecutableOnPath('ideviceinfo.exe') ??
            WindowsCheckerHelper.findFirstExisting([
              r'%LOCALAPPDATA%\414Unlock\tools\ideviceinfo.exe',
              r'%PROGRAMFILES%\414Unlock\tools\ideviceinfo.exe',
              r'C:\Program Files (x86)\iRemoveTools\iRemove Tools\libs\ideviceinfo.exe',
              r'C:\Program Files\iRemoveTools\iRemove Tools\libs\ideviceinfo.exe',
              r'C:\Program Files\iRemoveTools\iRemove Tools (A12+ Edition)\libs\ideviceinfo.exe',
              r'C:\Program Files\iRemoveTools\iRemove Tools (A12+ Edition)\ideviceinfo.exe',
              r'C:\tools\ideviceinfo.exe',
              r'C:\libimobiledevice\ideviceinfo.exe',
            ]);

    _cachedIdeviceIdPath ??=
        await WindowsCheckerHelper.findExecutableOnPath('idevice_id.exe') ??
            WindowsCheckerHelper.findFirstExisting([
              r'%LOCALAPPDATA%\414Unlock\tools\idevice_id.exe',
              r'%PROGRAMFILES%\414Unlock\tools\idevice_id.exe',
              r'C:\Program Files (x86)\iRemoveTools\iRemove Tools\libs\idevice_id.exe',
              r'C:\Program Files\iRemoveTools\iRemove Tools\libs\idevice_id.exe',
              r'C:\Program Files\iRemoveTools\iRemove Tools (A12+ Edition)\libs\idevice_id.exe',
              r'C:\tools\idevice_id.exe',
              r'C:\libimobiledevice\idevice_id.exe',
            ]);
  }

  /// Run `irecovery -q` for a device in Recovery or DFU mode.
  /// Safely returns parsed hardware details or null on failure.
  static Future<RecoveryQueryInfo?> queryRecoveryDevice({
    Duration timeout = const Duration(milliseconds: 2500),
  }) async {
    if (mockRecoveryQueryProvider != null) {
      return await mockRecoveryQueryProvider!();
    }

    try {
      await _ensureResolved();
      final exe = _cachedIrecoveryPath;
      if (exe == null) return null;

      final result = await Process.run(
        exe,
        ['-q'],
        workingDirectory: File(exe).parent.path,
        runInShell: false,
      ).timeout(timeout);

      if (result.exitCode != 0) return null;

      final stdoutStr = result.stdout as String;
      return parseIrecoveryOutput(stdoutStr);
    } catch (e) {
      AppLogger().warning('irecovery -q failed or timed out: $e');
      return null;
    }
  }

  /// Parses output from `irecovery -q`
  static RecoveryQueryInfo parseIrecoveryOutput(String output) {
    String? cpid;
    String? bdid;
    String? ecid;
    String? srnm;
    String? model;

    final lines = LineSplitter.split(output);
    for (final line in lines) {
      final parts = line.split(':');
      if (parts.length >= 2) {
        final key = parts[0].trim().toUpperCase();
        final value = parts.sublist(1).join(':').trim();

        switch (key) {
          case 'CPID':
            cpid = value.replaceAll('0x', '').toUpperCase();
            break;
          case 'BDID':
            bdid = value.replaceAll('0x', '').toUpperCase();
            break;
          case 'ECID':
            ecid = value.replaceAll('0x', '').toUpperCase();
            break;
          case 'SRNM':
            srnm = value;
            break;
          case 'MODEL':
            model = value;
            break;
        }
      }
    }

    String? productType;
    String? chipFamily;
    String? resolvedModel = model;

    if (cpid != null && bdid != null) {
      productType = AppleDeviceDatabase.lookupProductTypeByCpidBdid(
        cpidHex: cpid,
        bdidHex: bdid,
      );
      if (productType != null) {
        resolvedModel = AppleDeviceDatabase.mapProductType(productType);
      }
    }

    if (cpid != null) {
      chipFamily = AppleDeviceDatabase.lookupChipFamilyByCpid(cpid);
    }

    return RecoveryQueryInfo(
      cpid: cpid,
      bdid: bdid,
      ecid: ecid,
      serialNumber: srnm,
      model: resolvedModel,
      productType: productType,
      chipFamily: chipFamily,
    );
  }

  static Future<String?> _resolveFirstUdid(Duration timeout) async {
    final idExe = _cachedIdeviceIdPath;
    if (idExe == null) return null;
    try {
      final res = await Process.run(
        idExe,
        ['-l'],
        workingDirectory: File(idExe).parent.path,
        runInShell: false,
      ).timeout(timeout);
      if (res.exitCode == 0) {
        for (final line in LineSplitter.split(res.stdout as String)) {
          final clean = line.trim();
          if (clean.isNotEmpty && !clean.toLowerCase().contains('error')) {
            return clean;
          }
        }
      }
    } catch (_) {}
    return null;
  }

  /// Parses full output of `ideviceinfo` into [IdeviceInfoResult]
  static IdeviceInfoResult? parseIdeviceInfoOutput(String output) {
    final map = <String, String>{};
    for (final line in LineSplitter.split(output)) {
      final idx = line.indexOf(':');
      if (idx > 0 && !line.startsWith(' ')) {
        final key = line.substring(0, idx).trim();
        final value = line.substring(idx + 1).trim();
        if (value.isNotEmpty) {
          map[key] = value;
        }
      }
    }

    final pType = map['ProductType'];
    final pVer = map['ProductVersion'];
    final udid = map['UniqueDeviceID'];
    final serial = map['SerialNumber'];
    final imei = map['InternationalMobileEquipmentIdentity'];

    if (pType == null && pVer == null && udid == null && serial == null && imei == null) {
      return null;
    }

    return IdeviceInfoResult(
      productType: pType,
      productVersion: pVer,
      uniqueDeviceId: udid,
      deviceName: map['DeviceName'],
      buildVersion: map['BuildVersion'],
      serialNumber: serial,
      imei: imei,
      hardwareModel: map['HardwareModel'],
      hardwarePlatform: map['HardwarePlatform'],
      activationState: map['ActivationState'],
    );
  }

  /// Optional query via `ideviceinfo` targeting public non-restricted keys
  /// so it succeeds on activation-locked devices without user pairing.
  static Future<IdeviceInfoResult?> queryDeviceInfo({
    String? udid,
    Duration timeout = const Duration(milliseconds: 2500),
  }) async {
    if (mockIdeviceInfoProvider != null) {
      return await mockIdeviceInfoProvider!();
    }

    try {
      await _ensureResolved();
      final exe = _cachedIdeviceinfoPath;
      if (exe == null) return null;

      final targetUdid = (udid != null && udid.trim().isNotEmpty)
          ? udid.trim()
          : await _resolveFirstUdid(const Duration(milliseconds: 1000));

      final workDir = File(exe).parent.path;
      final args = targetUdid != null ? ['-u', targetUdid] : <String>[];
      final res = await Process.run(
        exe,
        args,
        workingDirectory: workDir,
        runInShell: false,
      ).timeout(timeout);

      if (res.exitCode == 0) {
        final parsed = parseIdeviceInfoOutput(res.stdout as String);
        if (parsed != null) return parsed;
      }

      // Retry without -u if -u yielded nothing
      if (targetUdid != null) {
        final fallbackRes = await Process.run(
          exe,
          [],
          workingDirectory: workDir,
          runInShell: false,
        ).timeout(timeout);
        if (fallbackRes.exitCode == 0) {
          final parsed = parseIdeviceInfoOutput(fallbackRes.stdout as String);
          if (parsed != null) return parsed;
        }
      }

      return null;
    } catch (_) {
      return null;
    }
  }
}
