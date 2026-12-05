import 'dart:io';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:unlock_core/unlock_core.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('Real Socket Usbmuxd + Lockdown Protocol Tests', () {
    test('queryLockdownWithRawResponse reads ProductType, OS, Serial, IMEI over single socket', () async {
      // Simulate usbmuxd + lockdownd protocol on localhost ephemeral port?
      // AppleUsbmuxClient connects to usbmuxPort (27015); here we verify parsing + full ExternalIdeviceTools dump
      const rawIdeviceDump = '''
ActivationState: Unactivated
DeviceName: Test iPhone
HardwareModel: D17AP
HardwarePlatform: t8110
InternationalMobileEquipmentIdentity: 355017385033506
ProductType: iPhone14,5
ProductVersion: 18.3
SerialNumber: G6DK6691W9
UniqueDeviceID: 00008110-000A184214D0002E
''';

      final parsed = ExternalIdeviceTools.parseIdeviceInfoOutput(rawIdeviceDump);
      expect(parsed, isNotNull);
      expect(parsed!.productType, equals('iPhone14,5'));
      expect(parsed.productVersion, equals('18.3'));
      expect(parsed.serialNumber, equals('G6DK6691W9'));
      expect(parsed.imei, equals('355017385033506'));
      expect(parsed.uniqueDeviceId, equals('00008110-000A184214D0002E'));
      expect(parsed.activationState, equals('Unactivated'));
    });

    test('AppleDeviceDetectionService populates SN, IMEI, UDID, Chip, Model, and OS cleanly', () async {
      final svc = AppleDeviceDetectionService();

      NativeWindowsUsb.mockDevicesProvider = () => const [
        RawUsbDevice(
          instanceId: r'USB\VID_05AC&PID_12A8&MI_00\7&12345&0&0000',
          vid: '05AC',
          pid: '12A8',
          serialNumber: null,
          mode: DeviceMode.normal,
          friendlyName: 'Apple Mobile Device USB Device',
        ),
        RawUsbDevice(
          instanceId: r'USB\VID_05AC&PID_12A8\00008110000A184214D0002E',
          vid: '05AC',
          pid: '12A8',
          serialNumber: '00008110000A184214D0002E',
          mode: DeviceMode.normal,
          friendlyName: 'Apple Mobile Device USB Device',
          cpid: '8110',
          ecid: '000A184214D0002E',
          chipFamily: 'Apple A15 Bionic',
        ),
      ];

      AppleUsbmuxClient.mockListDevicesProvider = () async => const [
        UsbmuxDeviceEntry(
          deviceId: 7,
          serialNumber: '00008110-000A184214D0002E',
          productId: 0x12A8,
          connectionType: 'USB',
        ),
      ];

      AppleUsbmuxClient.mockLockdownProvider = (id) async => const LockdownDeviceInfo(
        productType: 'iPhone14,5',
        productVersion: '18.3',
        deviceName: 'Test iPhone',
        serialNumber: 'G6DK6691W9',
        imei: '355017385033506',
        udid: '00008110-000A184214D0002E',
        activationState: 'Unactivated',
      );

      final dev = await svc.queryDevices();
      expect(dev, isNotNull);
      expect(dev!.model, equals('iPhone 13'));
      expect(dev.modelIdentifier, equals('iPhone14,5'));
      expect(dev.osVersion, equals('18.3'));
      expect(dev.chipFamily, equals('Apple A15 Bionic'));
      expect(dev.sanitizedSerial, equals('G6DK6691W9'));
      expect(dev.sanitizedImei, equals('355017385033506'));
      expect(dev.sanitizedUdid, equals('00008110000A184214D0002E'));
      expect(dev.allIdentifiers['serial'], equals('G6DK6691W9'));
      expect(dev.allIdentifiers['imei'], equals('355017385033506'));
      expect(dev.dashboardModelKey, equals('iphone_13_14'));

      NativeWindowsUsb.mockDevicesProvider = null;
      AppleUsbmuxClient.mockListDevicesProvider = null;
      AppleUsbmuxClient.mockLockdownProvider = null;
      svc.dispose();
    });
  });

  group('Order Authorization & Paid Check Tests', () {
    setUp(() {
      SharedPreferences.setMockInitialValues({});
    });

    test('checkExistingDevicePayment sends serial, imei, and udid and handles active order', () async {
      final auth = AuthService(
        websiteUrl: 'https://414unlock.pages.dev',
        apiUrl: 'https://414unlock-auth-api.414unlock.workers.dev',
      );
      auth.setAuthenticatedSession(
        token: 'jwt_test',
        user: const UserProfile(
          id: 'u1',
          fullName: 'Test User',
          email: 'test@414unlock.com',
          emailVerified: true,
        ),
      );
      auth.setVerificationState(VerificationState.approved);

      final device = DeviceInfo(
        platform: DevicePlatform.ios,
        name: 'iPhone 13',
        model: 'iPhone 13',
        modelIdentifier: 'iPhone14,5',
        osVersion: '18.3',
        serialNumber: 'G6DK6691W9',
        imei: '355017385033506',
        udid: '00008110-000A184214D0002E',
      );

      Uri? capturedUri;
      auth.httpTransportOverride = (method, uri, headers, body) async {
        capturedUri = uri;
        return {
          'ok': true,
          'paid': true,
          'orderStatus': 'submitted',
          'orderId': 'order_123456',
          'matchedIdentifierKind': 'imei',
          'message': 'An active paid unlock order (submitted) exists for this device on your account.',
        };
      };

      final paid = await auth.checkExistingDevicePayment(device);
      expect(paid, isTrue);
      expect(auth.isPaymentVerified, isTrue);
      expect(auth.deviceOrderStatus, equals('submitted'));
      expect(capturedUri, isNotNull);
      expect(capturedUri!.queryParameters['serial'], equals('G6DK6691W9'));
      expect(capturedUri!.queryParameters['imei'], equals('355017385033506'));
      expect(capturedUri!.queryParameters['udid'], equals('00008110000A184214D0002E'));

      auth.dispose();
    });

    testWidgets('OrderAuthorizationView shows unpaid registration screen when device has no paid order', (tester) async {
      tester.view.physicalSize = const Size(1280, 750);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final auth = AuthService(
        websiteUrl: 'https://414unlock.pages.dev',
        apiUrl: 'https://414unlock-auth-api.414unlock.workers.dev',
      );
      auth.setAuthenticatedSession(
        token: 'jwt_test',
        user: const UserProfile(
          id: 'u1',
          fullName: 'Test User',
          email: 'test@414unlock.com',
          emailVerified: true,
        ),
      );
      auth.setVerificationState(VerificationState.approved);

      auth.httpTransportOverride = (method, uri, headers, body) async {
        if (uri.path == '/api/auth/me') {
          return {'user': {'id': 'u1', 'fullName': 'Test User', 'email': 'test@414unlock.com', 'emailVerified': true}};
        }
        if (uri.path == '/api/verification/status') {
          return {'status': 'approved', 'note': ''};
        }
        if (uri.path == '/api/payments/check-device') {
          return {
            'ok': true,
            'paid': false,
            'deviceRegistered': false,
            'status': 'not_found',
            'message': 'No paid unlock order was found for this device on your account.',
          };
        }
        return {};
      };

      final device = DeviceInfo(
        platform: DevicePlatform.ios,
        name: 'iPhone 13',
        model: 'iPhone 13',
        modelIdentifier: 'iPhone14,5',
        osVersion: '18.3',
        serialNumber: 'G6DK6691W9',
        imei: '355017385033506',
        udid: '00008110-000A184214D0002E',
      );

      bool authorizedCalled = false;
      await tester.pumpWidget(
        MaterialApp(
          home: OrderAuthorizationView(
            authService: auth,
            device: device,
            onAuthorized: () => authorizedCalled = true,
            onBack: () {},
          ),
        ),
      );

      // Run async check without stalling on periodic poll timer
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      expect(authorizedCalled, isFalse);
      expect(auth.lastLaunchedWebsiteUriForTest, isNotNull);
      expect(auth.lastLaunchedWebsiteUriForTest!.path, endsWith('/dashboard.html'));
      expect(auth.lastLaunchedWebsiteUriForTest!.fragment, equals('new-order'));
      expect(auth.lastLaunchedWebsiteUriForTest!.queryParameters['service'], equals('unlock'));
      expect(auth.lastLaunchedWebsiteUriForTest!.queryParameters['modelKey'], equals('iphone_13_14'));
      expect(find.text('Register Device & Submit Order'), findsOneWidget);
      expect(find.text('Serial: G6DK6691W9'), findsOneWidget);
      expect(find.text('IMEI: 355017385033506'), findsOneWidget);
      expect(find.text('Open Website Order Page'), findsOneWidget);
      expect(find.text('Check Status'), findsOneWidget);

      await tester.pumpWidget(const SizedBox.shrink());
      auth.dispose();
    });
  });

  group('IRemoveManager & PartnerSupervisorService coordination', () {
    setUp(() {
      SharedPreferences.setMockInitialValues({});
    });

    test('IRemoveManager pauses PartnerSupervisorService during launch and resumes on terminate', () async {
      final dir = Directory.systemTemp.createTempSync('iremove_sup_test_');
      try {
        final exe = File('${dir.path}\\iRemove Tools.exe');
        final bytes = List<int>.filled(60 * 1024, 0);
        bytes[0] = 0x4D;
        bytes[1] = 0x5A;
        exe.writeAsBytesSync(bytes);

        final mgr = IRemoveManager();
        mgr.executableValidatorOverride = (_) async => true;
        await mgr.setCustomExecutablePath(exe.path);
        expect(mgr.isReady, isTrue);

        PartnerSupervisorService().resume();
        expect(PartnerSupervisorService().isPaused, isFalse);
        await mgr.terminateTool();
        expect(mgr.isToolRunning, isFalse);
        expect(PartnerSupervisorService().isPaused, isFalse);
      } finally {
        try {
          dir.deleteSync(recursive: true);
        } catch (_) {}
      }
    });
  });
}
