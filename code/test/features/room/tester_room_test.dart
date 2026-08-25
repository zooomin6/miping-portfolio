import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:miping/features/room/member_edit_dialog.dart';
import 'package:miping/features/room/room_models.dart';
import 'package:miping/features/room/room_providers.dart';
import 'package:miping/features/room/room_repository.dart';
import 'package:miping/features/room/tester_room.dart';

MemberEditUpdate _located({
  required String address,
  required double lat,
  required double lng,
  TransportMode transport = TransportMode.transit,
  bool checked = true,
}) {
  return MemberEditUpdate(
    address: address,
    lat: lat,
    lng: lng,
    transport: transport,
    checked: checked,
  );
}

void main() {
  test('가상 참여자 2명으로 시작하고 실제 방 정원까지만 추가한다', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final notifier = container.read(testerRoomProvider.notifier);

    expect(container.read(testerRoomProvider).members, hasLength(2));
    for (var i = 2; i < RoomRepository.maxParticipants; i++) {
      expect(notifier.addMember(), isTrue);
    }
    expect(
      container.read(testerRoomProvider).members,
      hasLength(RoomRepository.maxParticipants),
    );
    expect(notifier.addMember(), isFalse);
  });

  test('위치 없는 참여자는 참석할 수 없고 위치를 지우면 참석도 풀린다', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final notifier = container.read(testerRoomProvider.notifier);

    expect(() => notifier.setChecked('tester_1', true), throwsStateError);

    notifier.updateMember(
      'tester_1',
      _located(address: '강남역', lat: 37.4979, lng: 127.0276),
    );
    expect(container.read(testerRoomProvider).members.first.checked, isTrue);

    notifier.updateMember(
      'tester_1',
      const MemberEditUpdate(clearAddress: true),
    );
    final cleared = container.read(testerRoomProvider).members.first;
    expect(cleared.hasCoordinates, isFalse);
    expect(cleared.checked, isFalse);
  });

  testWidgets('횟수 문구 없이 가상 인원을 추가하고 계산 대상을 만든다', (tester) async {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final notifier = container.read(testerRoomProvider.notifier);
    notifier.updateMember(
      'tester_1',
      _located(address: '강남역', lat: 37.4979, lng: 127.0276),
    );
    notifier.updateMember(
      'tester_2',
      _located(
        address: '서울역',
        lat: 37.5547,
        lng: 126.9706,
        transport: TransportMode.car,
      ),
    );

    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: const MaterialApp(home: Scaffold(body: TesterRoomTab())),
      ),
    );
    await tester.pump();

    expect(find.text('가상 참여자 2/6'), findsOneWidget);
    expect(find.text('중간지점 찾기 · 테스트 전용'), findsOneWidget);
    expect(find.textContaining('회 남음'), findsNothing);

    await tester.tap(find.byKey(const Key('tester-add-member')));
    await tester.pump();
    expect(find.text('테스터 3'), findsOneWidget);

    await tester.tap(find.byKey(const Key('tester-find-midpoint')));
    await tester.pump();

    final origins = container.read(placeOriginsProvider);
    expect(origins.map((origin) => origin.name), ['테스터 1', '테스터 2']);
    expect(origins.first.lat, 37.4979);
    expect(origins.last.transportMode, TransportMode.car.code);
    expect(container.read(midpointOpenProvider), isTrue);
  });

  testWidgets('작은 높이에서도 참여자 카드와 테스트 계산 버튼이 넘치지 않는다', (tester) async {
    await tester.pumpWidget(
      const ProviderScope(
        child: MaterialApp(
          home: Scaffold(body: SizedBox(height: 154, child: TesterRoomTab())),
        ),
      ),
    );
    await tester.pump();

    expect(tester.takeException(), isNull);
    expect(find.text('인원 추가'), findsNothing);
    expect(find.text('중간지점 찾기 · 테스트 전용'), findsOneWidget);
  });
}
