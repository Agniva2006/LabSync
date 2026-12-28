import 'dart:async';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:google_sign_in/google_sign_in.dart';
import 'google_native.dart' if (dart.library.js_interop) 'google_web.dart';

class GoogleButton extends StatefulWidget {
  const GoogleButton({super.key, required this.busy, required this.onToken});

  final bool busy;
  final ValueChanged<String> onToken;

  @override
  State<GoogleButton> createState() => _GoogleButtonState();
}

class _GoogleButtonState extends State<GoogleButton> {
  static const _configuredId = String.fromEnvironment('GOOGLE_WEB_CLIENT_ID');
  static const webId = _configuredId == ''
      ? '460952407297-j1dn0dhe4lhag20es2s806kkf9l7brqe.apps.googleusercontent.com'
      : _configuredId;
  static const iosId = String.fromEnvironment('GOOGLE_IOS_CLIENT_ID');
  static final initialization = GoogleSignIn.instance.initialize(
    clientId: kIsWeb ? webId : (defaultTargetPlatform == TargetPlatform.iOS && iosId.isNotEmpty ? iosId : null),
    serverClientId: kIsWeb ? null : webId,
  );
  StreamSubscription<GoogleSignInAuthenticationEvent>? subscription;
  bool ready = false;
  bool pending = false;
  String? error;

  @override
  void initState() {
    super.initState();
    setup();
  }

  Future<void> setup() async {
    try {
      await initialization;
      if (!mounted) return;
      if (kIsWeb) {
        subscription = GoogleSignIn.instance.authenticationEvents.listen((event) {
          if (event is GoogleSignInAuthenticationEventSignIn) accept(event.user);
        }, onError: (_) => failed('Google sign-in connection failed. Check the OAuth client ID and authorized web origin.'));
      }
      setState(() => ready = true);
    } catch (_) {
      failed('Google sign-in could not initialize. Check the platform OAuth configuration.');
    }
  }

  void failed([String message = 'Google sign-in failed. Check your account and try again.']) {
    if (mounted) setState(() => error = message);
  }

  void accept(GoogleSignInAccount account) {
    if (!mounted || widget.busy || ModalRoute.of(context)?.isCurrent != true) return;
    final token = account.authentication.idToken;
    if (token == null) {
      failed();
      return;
    }
    setState(() => error = null);
    widget.onToken(token);
  }

  Future<void> signIn() async {
    setState(() => pending = true);
    try {
      accept(await GoogleSignIn.instance.authenticate());
    } on GoogleSignInException catch (e) {
      if (e.code != GoogleSignInExceptionCode.canceled) {
        failed('Google sign-in failed (${e.code}). Check the app OAuth client and signing SHA-1.');
      }
    } catch (_) {
      failed();
    } finally {
      if (mounted) setState(() => pending = false);
    }
  }

  @override
  void dispose() {
    subscription?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Column(children: [
    if (error != null) Text(error!, style: const TextStyle(color: Colors.orange)),
    if (ready)
      if (kIsWeb)
        IgnorePointer(ignoring: widget.busy, child: googleWebButton())
      else
        FilledButton.tonal(
          onPressed: widget.busy || pending ? null : signIn,
          child: const Text('Continue with Google'),
        ),
  ]);
}
