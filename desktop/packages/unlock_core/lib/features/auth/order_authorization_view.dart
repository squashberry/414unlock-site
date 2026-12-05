import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../../core/auth/auth_service.dart';
import '../../core/device/device_info.dart';
import '../../theme/app_theme.dart';
import '../../widgets/app_button.dart';

/// Verifies that the signed-in account is approved and that the currently
/// connected iPhone has a paid unlock order (or verified payment session)
/// before launching the partner unlock tool. Automatically opens the
/// website order-submission page if the device is not yet registered/paid.
class OrderAuthorizationView extends StatefulWidget {
  final AuthService authService;
  final DeviceInfo device;
  final VoidCallback onAuthorized;
  final VoidCallback onBack;

  const OrderAuthorizationView({
    super.key,
    required this.authService,
    required this.device,
    required this.onAuthorized,
    required this.onBack,
  });

  @override
  State<OrderAuthorizationView> createState() => _OrderAuthorizationViewState();
}

class _OrderAuthorizationViewState extends State<OrderAuthorizationView> {
  bool _isChecking = true;
  bool _authorized = false;
  bool _hasOpenedBrowserOnce = false;
  Timer? _pollTimer;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _verifyDeviceAuthorization(autoOpenIfUnpaid: true);
    });
    _pollTimer = Timer.periodic(const Duration(seconds: 4), (_) {
      if (mounted && !_isChecking && !_authorized) {
        _verifyDeviceAuthorization(autoOpenIfUnpaid: false, silent: true);
      }
    });
  }

  Future<void> _verifyDeviceAuthorization({
    required bool autoOpenIfUnpaid,
    bool silent = false,
  }) async {
    if (!mounted || _authorized) return;

    if (!silent) {
      setState(() {
        _isChecking = true;
      });
    }

    try {
      await widget.authService.refreshAccountStatus();
      if (!mounted) return;

      if (!widget.authService.isAuthenticated) {
        setState(() => _isChecking = false);
        return;
      }

      if (widget.authService.verificationState != VerificationState.approved) {
        if (autoOpenIfUnpaid && !_hasOpenedBrowserOnce) {
          _hasOpenedBrowserOnce = true;
          await widget.authService.openVerificationWebsite();
        }
        if (mounted) setState(() => _isChecking = false);
        return;
      }

      final paid = await widget.authService.checkExistingDevicePayment(widget.device);
      if (!mounted) return;

      if (paid) {
        _authorized = true;
        _pollTimer?.cancel();
        setState(() => _isChecking = false);
        widget.onAuthorized();
        return;
      }

      if (autoOpenIfUnpaid && !_hasOpenedBrowserOnce) {
        _hasOpenedBrowserOnce = true;
        await widget.authService.openOrderRegistrationWebsite(widget.device);
      }
    } finally {
      if (mounted && !_authorized) {
        setState(() => _isChecking = false);
      }
    }
  }

  void _copyValue(String label, String value) {
    Clipboard.setData(ClipboardData(text: value));
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text('$label copied — paste it into the website order form'),
        duration: const Duration(seconds: 2),
      ),
    );
  }

  @override
  void dispose() {
    _pollTimer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: widget.authService,
      builder: (context, _) {
        final auth = widget.authService;
        final verState = auth.verificationState;
        final needsVerification =
            auth.isAuthenticated && verState != VerificationState.approved;

        return Scaffold(
          backgroundColor: AppColors.background,
          body: Center(
            child: SingleChildScrollView(
              padding: const EdgeInsets.symmetric(horizontal: 32, vertical: 28),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 620),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.center,
                  children: [
                    Align(
                      alignment: Alignment.centerLeft,
                      child: TextButton.icon(
                        onPressed: widget.onBack,
                        icon: Icon(
                          Icons.arrow_back_rounded,
                          size: 16,
                          color: AppColors.textSecondary,
                        ),
                        label: Text(
                          'Back to Device',
                          style: TextStyle(
                            fontSize: 12,
                            color: AppColors.textSecondary,
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(height: 10),

                    Container(
                      width: 56,
                      height: 56,
                      decoration: BoxDecoration(
                        color: AppColors.card,
                        shape: BoxShape.circle,
                        border: Border.all(
                          color: (needsVerification
                                  ? AppColors.warning
                                  : AppColors.iphoneBlue)
                              .withValues(alpha: 0.5),
                          width: 2,
                        ),
                      ),
                      child: Center(
                        child: Icon(
                          _isChecking
                              ? Icons.sync_rounded
                              : needsVerification
                                  ? Icons.verified_user_outlined
                                  : Icons.receipt_long_rounded,
                          color: needsVerification
                              ? AppColors.warning
                              : AppColors.iphoneBlue,
                          size: 26,
                        ),
                      ),
                    ),
                    const SizedBox(height: 16),

                    Text(
                      _isChecking
                          ? 'Checking Device Order Status'
                          : needsVerification
                              ? 'Account Verification Required'
                              : 'Register Device & Submit Order',
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        fontSize: 23,
                        fontWeight: FontWeight.w700,
                        color: AppColors.textPrimary,
                        letterSpacing: -0.3,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      _isChecking
                          ? 'Verifying whether ${widget.device.modelName} is registered and paid on ${auth.user?.email ?? "your account"}...'
                          : needsVerification
                              ? 'Your 414Unlock account must be verified before registering a device order.'
                              : 'Submit and pay for an unlock order on 414unlock.pages.dev for this iPhone to proceed.',
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        fontSize: 13,
                        color: AppColors.textSecondary,
                        height: 1.4,
                      ),
                    ),
                    const SizedBox(height: 24),

                    if (_isChecking) ...[
                      ClipRRect(
                        borderRadius: BorderRadius.circular(4),
                        child: LinearProgressIndicator(
                          backgroundColor: AppColors.cardBorder,
                          valueColor: const AlwaysStoppedAnimation<Color>(
                            AppColors.iphoneBlue,
                          ),
                          minHeight: 6,
                        ),
                      ),
                    ] else ...[
                      Container(
                        width: double.infinity,
                        padding: const EdgeInsets.all(22),
                        decoration: AppColors.liquidGlassDecoration(
                          radius: 16,
                          elevated: true,
                        ),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            // Device Info & Quick Copy Strip
                            Row(
                              children: [
                                const Icon(
                                  Icons.phone_iphone_rounded,
                                  color: AppColors.iphoneBlue,
                                  size: 22,
                                ),
                                const SizedBox(width: 10),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment: CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        widget.device.modelName,
                                        style: TextStyle(
                                          fontSize: 15,
                                          fontWeight: FontWeight.w700,
                                          color: AppColors.textPrimary,
                                        ),
                                      ),
                                      Text(
                                        [
                                          if (widget.device.modelIdentifier != null)
                                            widget.device.modelIdentifier!,
                                          if (widget.device.osVersion != null)
                                            'iOS ${widget.device.osVersion!}',
                                        ].join(' · '),
                                        style: TextStyle(
                                          fontSize: 12,
                                          color: AppColors.textSecondary,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ],
                            ),

                            if (widget.device.sanitizedSerial != null ||
                                widget.device.sanitizedImei != null) ...[
                              const SizedBox(height: 14),
                              Divider(color: AppColors.cardBorder, height: 1),
                              const SizedBox(height: 14),
                              Wrap(
                                spacing: 10,
                                runSpacing: 8,
                                children: [
                                  if (widget.device.sanitizedSerial != null)
                                    _buildCopyChip(
                                      'Serial: ${widget.device.sanitizedSerial!}',
                                      () => _copyValue(
                                        'Serial Number',
                                        widget.device.sanitizedSerial!,
                                      ),
                                    ),
                                  if (widget.device.sanitizedImei != null)
                                    _buildCopyChip(
                                      'IMEI: ${widget.device.sanitizedImei!}',
                                      () => _copyValue(
                                        'IMEI',
                                        widget.device.sanitizedImei!,
                                      ),
                                    ),
                                ],
                              ),
                            ],

                            const SizedBox(height: 16),
                            Container(
                              width: double.infinity,
                              padding: const EdgeInsets.all(12),
                              decoration: BoxDecoration(
                                color: AppColors.warning.withValues(alpha: 0.08),
                                borderRadius: BorderRadius.circular(10),
                                border: Border.all(
                                  color: AppColors.warning.withValues(alpha: 0.35),
                                ),
                              ),
                              child: Text(
                                needsVerification
                                    ? 'Verification Status: ${verState.name.toUpperCase()}${auth.verificationNote.isNotEmpty ? " — ${auth.verificationNote}" : ""}'
                                    : (auth.deviceCheckMessage.isNotEmpty
                                        ? auth.deviceCheckMessage
                                        : 'No paid unlock order was found for this device. Register and submit an order on your website dashboard.'),
                                style: TextStyle(
                                  fontSize: 12.5,
                                  color: AppColors.textPrimary,
                                  height: 1.4,
                                ),
                              ),
                            ),

                            if (!needsVerification) ...[
                              const SizedBox(height: 14),
                              Text(
                                '1. Write or paste the Serial Number / IMEI above into the Request Service form on 414unlock.pages.dev.\n'
                                '2. Submit the iPhone unlock order from your wallet.\n'
                                '3. Return here — 414Unlock checks automatically every few seconds.',
                                style: TextStyle(
                                  fontSize: 12,
                                  color: AppColors.textSecondary,
                                  height: 1.5,
                                ),
                              ),
                            ],

                            const SizedBox(height: 20),
                            Wrap(
                              spacing: 12,
                              runSpacing: 10,
                              alignment: WrapAlignment.start,
                              children: [
                                AppButton(
                                  text: needsVerification
                                      ? 'Open Verification Page'
                                      : 'Open Website Order Page',
                                  icon: Icons.open_in_browser_rounded,
                                  variant: AppButtonVariant.primary,
                                  onPressed: () {
                                    if (needsVerification) {
                                      auth.openVerificationWebsite();
                                    } else {
                                      auth.openOrderRegistrationWebsite(widget.device);
                                    }
                                  },
                                ),
                                AppButton(
                                  text: 'Check Status',
                                  icon: Icons.refresh_rounded,
                                  variant: AppButtonVariant.secondary,
                                  onPressed: () =>
                                      _verifyDeviceAuthorization(autoOpenIfUnpaid: false),
                                ),
                              ],
                            ),
                          ],
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ),
        );
      },
    );
  }

  Widget _buildCopyChip(String label, VoidCallback onTap) {
    return InkWell(
      borderRadius: BorderRadius.circular(8),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          color: AppColors.iphoneBlue.withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(8),
          border: Border.all(
            color: AppColors.iphoneBlue.withValues(alpha: 0.28),
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              label,
              style: TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w600,
                color: AppColors.textPrimary,
              ),
            ),
            const SizedBox(width: 6),
            const Icon(
              Icons.copy_rounded,
              size: 13,
              color: AppColors.iphoneBlue,
            ),
          ],
        ),
      ),
    );
  }
}
