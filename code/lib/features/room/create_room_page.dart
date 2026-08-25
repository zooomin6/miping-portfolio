import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

/// 방 생성 화면 (지금은 라우팅 확인용 껍데기).
///
/// 실제 방 생성 기능은 '방 담당' 팀원이 이 파일을 채운다.
class CreateRoomPage extends StatelessWidget {
  const CreateRoomPage({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('방 만들기')),
      body: Center(
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Text('여기에 방 생성 화면이 들어갈 예정'),
            const SizedBox(height: 24),
            OutlinedButton(
              onPressed: () => context.go('/'),
              child: const Text('← 홈으로'),
            ),
          ],
        ),
      ),
    );
  }
}
