import '../../widgets/google_button.dart';
import 'package:flutter/material.dart';
import 'package:flutter_animate/flutter_animate.dart';
import 'package:go_router/go_router.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../../core/constants.dart';
import '../../widgets/glass_card.dart';
import '../../services/api_service.dart';
import '../../core/current_user.dart';

class LoginScreen extends StatefulWidget {
  const LoginScreen({super.key});

  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  final ApiService _apiService = ApiService();

  bool _isLoading = false;
  void _handleLogin(String idToken) async {
    if (_isLoading) return;
    setState(() => _isLoading = true);

    try {
      final result = await _apiService.login(idToken);

      if (mounted) setState(() => _isLoading = false);

      if (result['success'] == true) {
        final user = result['user'];

        // 🔍 DEBUG: Print user data received from backend
        print('✅ Login successful!');
        print('🔍 User data received: $user');
        print('🔍 User ID from backend: ${user['userId']}');
        print('🔍 User name: ${user['name']}');
        print('🔍 User role: ${user['role']}');

        // Set user data
        CurrentUser.setUser(user);

        // 🔍 DEBUG: Verify CurrentUser is set
        print('🔍 CurrentUser.userId after setUser: "${CurrentUser.userId}"');
        print('🔍 CurrentUser.name after setUser: "${CurrentUser.name}"');
        print('🔍 CurrentUser.role after setUser: "${CurrentUser.role}"');

        // Always save token and user data to SharedPreferences
        await _apiService.saveToken(result['token']);
        final prefs = await SharedPreferences.getInstance();
        await prefs.setString(AppConstants.userIdKey, user['userId'] ?? '');
        await prefs.setString(AppConstants.userNameKey, user['name'] ?? '');
        await prefs.setString(AppConstants.userEmailKey, user['email'] ?? '');
        await prefs.setString(AppConstants.userRoleKey, user['role'] ?? 'user');
        print('💾 User data persisted to SharedPreferences');

        if (!mounted) return;

        // Show success message
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('Welcome back, ${user['name']}!'),
            backgroundColor: AppColors.success,
            behavior: SnackBarBehavior.floating,
            shape:
                RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
          ),
        );

        // Auto-redirect based on role
        final role = user['role'] ?? 'user';
        print('🚀 Redirecting to: ${role == 'admin' ? '/admin' : '/user'}');

        if (role == 'admin') {
          context.go('/admin');
        } else {
          context.go('/user');
        }
      } else {
        print('❌ Login failed: ${result['message']}');

        if (!mounted) return;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(result['message'] ?? 'Login failed'),
            backgroundColor: AppColors.danger,
            behavior: SnackBarBehavior.floating,
            shape:
                RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
          ),
        );
      }
    } catch (e) {
      if (mounted) setState(() => _isLoading = false);
      print('❌ Login error: $e');

      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('Connection error: $e'),
          backgroundColor: AppColors.danger,
          behavior: SnackBarBehavior.floating,
          shape:
              RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
        ),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: Container(
        decoration: const BoxDecoration(color: AppColors.bgDark),
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 450),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  // Logo & Title
                  Column(
                    children: [
                      Image.asset(
                        'assets/images/iit_kgp_profile.png',
                        width: 100,
                        height: 100,
                        errorBuilder: (context, error, stackTrace) {
                          return const Icon(Icons.hexagon_outlined,
                              size: 64, color: AppColors.neonCyan);
                        },
                      )
                          .animate()
                          .scale(duration: 600.ms, curve: Curves.easeOutBack),
                      const SizedBox(height: 16),
                      Text(
                        'INDIAN INSTITUTE OF TECHNOLOGY KHARAGPUR',
                        textAlign: TextAlign.center,
                        style: TextStyle(
                          color: AppColors.neonCyan,
                          fontSize: 12,
                          letterSpacing: 2,
                          fontWeight: FontWeight.bold,
                        ),
                      ).animate().fade(delay: 400.ms, duration: 800.ms),
                      const SizedBox(height: 16),
                      Text(
                        'LABSYNC',
                        style: TextStyle(
                          fontFamily: 'Rajdhani',
                          fontSize: 36,
                          fontWeight: FontWeight.w800,
                          color: AppColors.textPrimary,
                          letterSpacing: 4,
                        ),
                      ).animate().fade(duration: 800.ms).slideY(begin: 0.2),
                      const SizedBox(height: 8),
                      Text(
                        'Smart Laboratory Access & Asset Tracking',
                        style: TextStyle(
                          color: AppColors.neonCyan,
                          fontSize: 14,
                          letterSpacing: 2,
                          fontWeight: FontWeight.w600,
                        ),
                      ).animate().fade(delay: 400.ms, duration: 800.ms),
                    ],
                  ),
                  const SizedBox(height: 40),

                  // Login Form
                  GlassCard(
                    padding: const EdgeInsets.all(32),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          const Text(
                            'SIGN IN TO YOUR ACCOUNT',
                            style: TextStyle(
                              color: AppColors.textSecondary,
                              fontSize: 12,
                              letterSpacing: 2,
                              fontWeight: FontWeight.bold,
                            ),
                          ),
                          const SizedBox(height: 24),
                          GoogleButton(busy: _isLoading, onToken: _handleLogin),
                          const SizedBox(height: 24),

                          // Register Link
                          Row(
                            mainAxisAlignment: MainAxisAlignment.center,
                            children: [
                              Text(
                                "Don't have an account? ",
                                style: TextStyle(
                                    color: AppColors.textMuted, fontSize: 12),
                              ),
                              GestureDetector(
                                onTap: () => context.go('/register'),
                                child: const Text(
                                  'REGISTER',
                                  style: TextStyle(
                                    color: AppColors.neonCyan,
                                    fontSize: 12,
                                    fontWeight: FontWeight.bold,
                                    letterSpacing: 1,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ],
                      ),
                  )
                      .animate()
                      .fade(duration: 1000.ms, delay: 200.ms)
                      .slideY(begin: 0.1),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
