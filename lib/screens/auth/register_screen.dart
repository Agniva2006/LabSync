import 'package:flutter/material.dart';
import 'package:flutter_animate/flutter_animate.dart';
import 'package:go_router/go_router.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../../core/constants.dart';
import '../../widgets/glass_card.dart';
import '../../widgets/neon_button.dart';
import '../../services/api_service.dart';
import '../../core/current_user.dart';

class RegisterScreen extends StatefulWidget {
  const RegisterScreen({super.key});

  @override
  State<RegisterScreen> createState() => _RegisterScreenState();
}

class _RegisterScreenState extends State<RegisterScreen> {
  final _formKey = GlobalKey<FormState>();
  final _nameController = TextEditingController();
  final _emailController = TextEditingController();
  final _passwordController = TextEditingController();
  final _confirmPasswordController = TextEditingController();
  final _departmentController = TextEditingController();
  final _otpController = TextEditingController();
  final ApiService _apiService = ApiService();

  bool _isLoading = false;
  bool _isObscure = true;
  bool _isConfirmObscure = true;
  bool _otpSent = false;
  bool _emailVerified = false;
  // Self-registration always creates a USER. Admins are created by an admin.
  static const String _selectedRole = 'user';

  void _handleRegister() async {
    if (_isLoading) return;
    if (!_formKey.currentState!.validate()) {
      return;
    }

    setState(() => _isLoading = true);

    try {
      if (!_otpSent) {
        final otpResult = await _apiService.sendOTP(
          _emailController.text.trim(),
          purpose: 'register',
        );
        if (!mounted) return;
        setState(() => _isLoading = false);
        if (otpResult['success'] == true) {
          setState(() {
            _otpSent = true;
          });
          _showMessage(otpResult['message'] ?? 'Verification code requested', AppColors.success);
        } else {
          _showMessage(otpResult['message'] ?? 'Could not send verification code', AppColors.danger);
        }
        return;
      }

      if (!_emailVerified) {
        final verification = await _apiService.verifyOTP(
          email: _emailController.text.trim(),
          otp: _otpController.text.trim(),
          purpose: 'register',
        );
        if (verification['success'] != true) {
          if (!mounted) return;
          setState(() => _isLoading = false);
          _showMessage(verification['message'] ?? 'Invalid verification code', AppColors.danger);
          return;
        }
        _emailVerified = true;
      }
      print('📝 Attempting registration for: ${_emailController.text}');

      final result = await _apiService.register(
        _nameController.text.trim(),
        _emailController.text.trim(),
        _passwordController.text, // Don't trim password
        _departmentController.text.trim(),
        role: _selectedRole,
      );

      if (!mounted) return;
      setState(() => _isLoading = false);

      if (result['success'] == true) {
        final user = result['user'];

        // 🔍 DEBUG: Print user data received from backend
        print('✅ Registration successful!');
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

        // ✅ Save token and user data for session persistence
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
            content: Text('Welcome to LabSync, ${user['name']}!'),
            backgroundColor: AppColors.success,
            behavior: SnackBarBehavior.floating,
            shape:
                RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
          ),
        );

        // Navigate to user dashboard
        print('🚀 Redirecting to: /user');
        context.go('/user');
      } else {
        print('❌ Registration failed: ${result['message']}');

        if (!mounted) return;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(result['message'] ?? 'Registration failed'),
            backgroundColor: AppColors.danger,
            behavior: SnackBarBehavior.floating,
            shape:
                RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
          ),
        );
      }
    } catch (e) {
      if (mounted) setState(() => _isLoading = false);
      print('❌ Registration error: $e');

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

  void _showMessage(String message, Color color) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message), backgroundColor: color),
    );
  }

  Future<void> _resendOtp() async {
    if (_isLoading) return;
    setState(() => _isLoading = true);
    final result = await _apiService.sendOTP(
      _emailController.text.trim(),
      purpose: 'register',
    );
    if (!mounted) return;
    setState(() => _isLoading = false);
    if (result['success'] == true) {
      setState(() {
        _otpController.clear();
        _emailVerified = false;
      });
      _showMessage(result['message'] ?? 'A new code was requested', AppColors.success);
    } else {
      _showMessage(result['message'] ?? 'Could not resend verification code', AppColors.danger);
    }
  }

  @override
  void dispose() {
    _nameController.dispose();
    _emailController.dispose();
    _passwordController.dispose();
    _confirmPasswordController.dispose();
    _departmentController.dispose();
    _otpController.dispose();
    super.dispose();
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
                  Column(
                    children: [
                      const Icon(Icons.hexagon_outlined,
                              size: 64, color: AppColors.neonCyan)
                          .animate()
                          .scale(duration: 600.ms, curve: Curves.easeOutBack)
                          .then()
                          .shimmer(
                              duration: 2000.ms, color: AppColors.neonCyan),
                      const SizedBox(height: 16),
                      Text(
                        'CREATE ACCOUNT',
                        style: TextStyle(
                          fontFamily: 'Rajdhani',
                          fontSize: 32,
                          fontWeight: FontWeight.w800,
                          color: AppColors.textPrimary,
                          letterSpacing: 4,
                        ),
                      ).animate().fade(duration: 800.ms).slideY(begin: 0.2),
                      const SizedBox(height: 8),
                      Text(
                        'Join LabSync System',
                        style: TextStyle(
                          color: AppColors.neonCyan,
                          fontSize: 14,
                          letterSpacing: 2,
                          fontWeight: FontWeight.w600,
                        ),
                      ).animate().fade(delay: 400.ms, duration: 800.ms),
                    ],
                  ),
                  const SizedBox(height: 32),
                  GlassCard(
                    padding: const EdgeInsets.all(32),
                    child: Form(
                      key: _formKey,
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          const Text(
                            'USER REGISTRATION',
                            style: TextStyle(
                              color: AppColors.textSecondary,
                              fontSize: 12,
                              letterSpacing: 2,
                              fontWeight: FontWeight.bold,
                            ),
                          ),
                          const SizedBox(height: 24),

                          // Full Name Field
                          TextFormField(
                            controller: _nameController,
                            style:
                                const TextStyle(color: AppColors.textPrimary),
                            decoration: const InputDecoration(
                              labelText: 'FULL NAME',
                              prefixIcon: Icon(Icons.person_outline,
                                  color: AppColors.neonCyan),
                            ),
                            validator: (value) {
                              if (value == null || value.isEmpty) {
                                return 'Full name is required';
                              }
                              if (value.trim().length < 2) {
                                return 'Name must be at least 2 characters';
                              }
                              return null;
                            },
                          ),
                          const SizedBox(height: 16),

                          // Email Field
                          TextFormField(
                            controller: _emailController,
                            onChanged: (value) {
                              if (_otpSent) {
                                setState(() {
                                  _otpSent = false;
                                  _emailVerified = false;
                                  _otpController.clear();
                                });
                              }
                            },
                            style:
                                const TextStyle(color: AppColors.textPrimary),
                            keyboardType: TextInputType.emailAddress,
                            decoration: const InputDecoration(
                              labelText: 'EMAIL',
                              prefixIcon: Icon(Icons.email_outlined,
                                  color: AppColors.neonCyan),
                            ),
                            validator: (value) {
                              if (value == null || value.isEmpty) {
                                return 'Email is required';
                              }
                              if (!isValidEmail(value)) {
                                return 'Enter a valid email address';
                              }
                              return null;
                            },
                          ),
                          const SizedBox(height: 16),

                          if (_otpSent) ...[
                            TextFormField(
                              controller: _otpController,
                              keyboardType: TextInputType.number,
                              maxLength: 6,
                              style: const TextStyle(
                                color: AppColors.textPrimary,
                                letterSpacing: 5,
                                fontWeight: FontWeight.bold,
                              ),
                              decoration: InputDecoration(
                                labelText: 'EMAIL VERIFICATION CODE',
                                prefixIcon: const Icon(Icons.verified_user_outlined,
                                    color: AppColors.neonPurple),
                                helperText: 'Enter the 6-digit code sent to your email',
                                helperStyle: const TextStyle(color: AppColors.textSecondary),
                              ),
                              onChanged: (value) {
                                final digits = value.replaceAll(RegExp(r'\D'), '');
                                if (digits != value) {
                                  final limited = digits.length > 6 ? digits.substring(0, 6) : digits;
                                  _otpController.value = TextEditingValue(
                                    text: limited,
                                    selection: TextSelection.collapsed(offset: limited.length),
                                  );
                                }
                              },
                              validator: (value) => !_otpSent ||
                                      (value != null && RegExp(r'^\d{6}$').hasMatch(value))
                                  ? null
                                  : 'Enter the 6-digit code',
                            ),
                            Align(
                              alignment: Alignment.centerRight,
                              child: TextButton(
                                onPressed: _isLoading ? null : _resendOtp,
                                child: const Text('RESEND CODE'),
                              ),
                            ),
                          ],

                          // Department Field
                          TextFormField(
                            controller: _departmentController,
                            style:
                                const TextStyle(color: AppColors.textPrimary),
                            decoration: const InputDecoration(
                              labelText: 'DEPARTMENT',
                              prefixIcon: Icon(Icons.business_outlined,
                                  color: AppColors.neonCyan),
                              hintText: 'e.g., Computer Science',
                            ),
                            validator: (value) {
                              if (value == null || value.isEmpty) {
                                return 'Department is required';
                              }
                              return null;
                            },
                          ),
                          const SizedBox(height: 16),

                          // Account Role is always USER at self-registration.
                          // Admin accounts are created by an existing admin only,
                          // so no role choice is offered here.
                          Container(
                            width: double.infinity,
                            padding: const EdgeInsets.symmetric(
                                horizontal: 12, vertical: 10),
                            decoration: BoxDecoration(
                              color: AppColors.neonCyan.withOpacity(0.1),
                              borderRadius: BorderRadius.circular(8),
                              border: Border.all(
                                  color: AppColors.neonCyan.withOpacity(0.4)),
                            ),
                            child: const Row(
                              children: [
                                Icon(Icons.person_outline,
                                    size: 16, color: AppColors.neonCyan),
                                SizedBox(width: 8),
                                Text(
                                  'ACCOUNT TYPE: USER',
                                  style: TextStyle(
                                    color: AppColors.neonCyan,
                                    fontSize: 11,
                                    letterSpacing: 1.2,
                                    fontWeight: FontWeight.bold,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(height: 16),

                          // Password Field
                          TextFormField(
                            controller: _passwordController,
                            style:
                                const TextStyle(color: AppColors.textPrimary),
                            obscureText: _isObscure,
                            decoration: InputDecoration(
                              labelText: 'PASSWORD',
                              prefixIcon: const Icon(Icons.lock_outline,
                                  color: AppColors.neonCyan),
                              suffixIcon: IconButton(
                                icon: Icon(
                                  _isObscure
                                      ? Icons.visibility_off
                                      : Icons.visibility,
                                  color: AppColors.textMuted,
                                ),
                                onPressed: () =>
                                    setState(() => _isObscure = !_isObscure),
                              ),
                              helperText:
                                  'Min 8 chars, 1 letter, 1 number, 1 special char',
                              helperStyle: const TextStyle(
                                color: AppColors.textMuted,
                                fontSize: 11,
                              ),
                            ),
                            validator: (value) {
                              if (value == null || value.isEmpty) {
                                return 'Password is required';
                              }
                              if (value.length < 8) {
                                return 'Password must be at least 8 characters';
                              }
                              if (!isValidPassword(value)) {
                                return 'Password must contain letters, numbers, and special characters';
                              }
                              return null;
                            },
                          ),
                          const SizedBox(height: 16),

                          // Confirm Password Field
                          TextFormField(
                            controller: _confirmPasswordController,
                            style:
                                const TextStyle(color: AppColors.textPrimary),
                            obscureText: _isConfirmObscure,
                            decoration: InputDecoration(
                              labelText: 'CONFIRM PASSWORD',
                              prefixIcon: const Icon(Icons.lock_outline,
                                  color: AppColors.neonCyan),
                              suffixIcon: IconButton(
                                icon: Icon(
                                  _isConfirmObscure
                                      ? Icons.visibility_off
                                      : Icons.visibility,
                                  color: AppColors.textMuted,
                                ),
                                onPressed: () => setState(() =>
                                    _isConfirmObscure = !_isConfirmObscure),
                              ),
                            ),
                            validator: (value) {
                              if (value == null || value.isEmpty) {
                                return 'Please confirm your password';
                              }
                              if (value != _passwordController.text) {
                                return 'Passwords do not match';
                              }
                              return null;
                            },
                          ),
                          const SizedBox(height: 32),

                          // Register Button
                          NeonButton(
                            text: _otpSent ? 'VERIFY & CREATE ACCOUNT' : 'SEND VERIFICATION CODE',
                            icon: Icons.person_add,
                            isLoading: _isLoading,
                            onPressed: _handleRegister,
                          ),
                          const SizedBox(height: 24),

                          // Login Link
                          Row(
                            mainAxisAlignment: MainAxisAlignment.center,
                            children: [
                              Text(
                                'Already have an account? ',
                                style: TextStyle(
                                    color: AppColors.textMuted, fontSize: 12),
                              ),
                              GestureDetector(
                                onTap: () => context.go('/login'),
                                child: const Text(
                                  'LOGIN',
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
