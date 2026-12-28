import 'package:flutter/material.dart';
import '../core/constants.dart';

/// A quiet, academic background for account screens.
class EducationBackdrop extends StatelessWidget {
  const EducationBackdrop({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) => ColoredBox(
        color: AppColors.bgDark,
        child: CustomPaint(
          painter: _AcademicPatternPainter(),
          child: child,
        ),
      );
}

class _AcademicPatternPainter extends CustomPainter {
  @override
  void paint(Canvas canvas, Size size) {
    final pen = Paint()
      ..color = AppColors.neonCyan.withOpacity(0.11)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.5
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;

    // Open book in the upper left.
    final book = Path()
      ..moveTo(size.width * .06, size.height * .16)
      ..quadraticBezierTo(size.width * .13, size.height * .12,
          size.width * .20, size.height * .17)
      ..lineTo(size.width * .20, size.height * .25)
      ..quadraticBezierTo(size.width * .13, size.height * .20,
          size.width * .06, size.height * .24)
      ..close()
      ..moveTo(size.width * .20, size.height * .17)
      ..lineTo(size.width * .20, size.height * .25);
    canvas.drawPath(book, pen);
    canvas.drawLine(Offset(size.width * .085, size.height * .18),
        Offset(size.width * .16, size.height * .185), pen);
    canvas.drawLine(Offset(size.width * .085, size.height * .205),
        Offset(size.width * .16, size.height * .21), pen);

    // Simple laboratory flask in the lower right.
    final flask = Path()
      ..moveTo(size.width * .84, size.height * .72)
      ..lineTo(size.width * .84, size.height * .79)
      ..lineTo(size.width * .79, size.height * .88)
      ..quadraticBezierTo(size.width * .84, size.height * .91,
          size.width * .91, size.height * .88)
      ..lineTo(size.width * .86, size.height * .79)
      ..lineTo(size.width * .86, size.height * .72)
      ..moveTo(size.width * .84, size.height * .72)
      ..lineTo(size.width * .86, size.height * .72)
      ..moveTo(size.width * .81, size.height * .85)
      ..quadraticBezierTo(size.width * .85, size.height * .83,
          size.width * .89, size.height * .85);
    canvas.drawPath(flask, pen);

    // A small ruled notebook mark in the upper right.
    final note = RRect.fromRectAndRadius(
      Rect.fromLTWH(size.width * .83, size.height * .12, 34, 42),
      const Radius.circular(4),
    );
    canvas.drawRRect(note, pen);
    for (var i = 0; i < 3; i++) {
      final y = size.height * .135 + i * 9;
      canvas.drawLine(Offset(size.width * .85, y),
          Offset(size.width * .89, y), pen);
    }
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}
