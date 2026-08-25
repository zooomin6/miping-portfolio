import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../theme/app_colors.dart';
import '../../theme/app_spacing.dart';
import '../../theme/app_typography.dart';
import 'member_edit_dialog.dart';
import 'midpoint_models.dart';
import 'midpoint_repository.dart';
import 'room_detail_tab.dart';
import 'room_models.dart';
import 'room_providers.dart';
import 'room_repository.dart';

/// `flutter run`에서만 여는 로컬 테스터 방 상태.
///
/// 실제 Firestore 방이나 계정을 만들지 않는다. 혼자서도 여러 출발지와 참석 조합을
/// 만들 수 있게 가상 참여자만 앱 메모리에 둔다. 앱을 다시 실행하면 초기화된다.
class TesterRoomState {
  const TesterRoomState({
    required this.open,
    required this.members,
    required this.nextMemberNumber,
  });

  final bool open;
  final List<RoomMember> members;
  final int nextMemberNumber;

  Room get room => Room(
    id: testerRoomId,
    code: 'LOCAL',
    name: '테스터 방',
    meetingName: '테스트 약속',
    // 테스터 계산은 방 밖 계산 경로를 써 이 값이 서버로 가지 않는다. 화면 모델에서
    // 참석 기능을 활성화하기 위해 미래 시각만 둔다.
    meetingAt: DateTime.now().add(const Duration(hours: 1)),
    members: members,
  );

  TesterRoomState copyWith({
    bool? open,
    List<RoomMember>? members,
    int? nextMemberNumber,
  }) {
    return TesterRoomState(
      open: open ?? this.open,
      members: members ?? this.members,
      nextMemberNumber: nextMemberNumber ?? this.nextMemberNumber,
    );
  }
}

const testerRoomId = '__local_tester_room__';

class TesterRoomNotifier extends Notifier<TesterRoomState> {
  @override
  TesterRoomState build() => const TesterRoomState(
    open: false,
    members: [
      RoomMember(uid: 'tester_1', name: '테스터 1'),
      RoomMember(uid: 'tester_2', name: '테스터 2'),
    ],
    nextMemberNumber: 3,
  );

  void open() => state = state.copyWith(open: true);

  void close() => state = state.copyWith(open: false);

  bool addMember() {
    if (state.members.length >= RoomRepository.maxParticipants) return false;
    final number = state.nextMemberNumber;
    state = state.copyWith(
      members: [
        ...state.members,
        RoomMember(uid: 'tester_$number', name: '테스터 $number'),
      ],
      nextMemberNumber: number + 1,
    );
    return true;
  }

  void removeMember(String uid) {
    state = state.copyWith(
      members: state.members.where((member) => member.uid != uid).toList(),
    );
  }

  void setChecked(String uid, bool checked) {
    _replace(uid, (member) {
      if (checked && !member.hasCoordinates) {
        throw StateError('참석하려면 좌표가 있는 출발 위치가 필요합니다.');
      }
      return _copyMember(member, checked: checked);
    });
  }

  void updateMember(String uid, MemberEditUpdate update) {
    _replace(uid, (member) {
      final address = update.clearAddress
          ? null
          : update.address ?? member.address;
      final lat = update.clearAddress
          ? null
          : update.address == null
          ? member.lat
          : update.lat;
      final lng = update.clearAddress
          ? null
          : update.address == null
          ? member.lng
          : update.lng;
      final hasCoordinates = lat != null && lng != null;
      final checked = !hasCoordinates
          ? false
          : update.checked ?? member.checked;
      if (update.checked == true && !hasCoordinates) {
        throw StateError('참석하려면 좌표가 있는 출발 위치가 필요합니다.');
      }

      return RoomMember(
        uid: member.uid,
        name: update.nickname ?? member.name,
        address: address,
        lat: lat,
        lng: lng,
        transport: update.transport ?? member.transport,
        checked: checked,
      );
    });
  }

  void _replace(String uid, RoomMember Function(RoomMember member) update) {
    state = state.copyWith(
      members: [
        for (final member in state.members)
          if (member.uid == uid) update(member) else member,
      ],
    );
  }

  RoomMember _copyMember(RoomMember member, {required bool checked}) {
    return RoomMember(
      uid: member.uid,
      name: member.name,
      address: member.address,
      lat: member.lat,
      lng: member.lng,
      transport: member.transport,
      checked: checked,
    );
  }
}

final testerRoomProvider = NotifierProvider<TesterRoomNotifier, TesterRoomState>(
  TesterRoomNotifier.new,
);

/// 테스터 방 참여자 화면. 실제 방 카드와 위치 편집 팝업을 그대로 재사용한다.
class TesterRoomTab extends ConsumerWidget {
  const TesterRoomTab({super.key});

  void _snack(BuildContext context, String message) {
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
  }

  void _addMember(BuildContext context, WidgetRef ref) {
    if (!ref.read(testerRoomProvider.notifier).addMember()) {
      _snack(context, '실제 방과 같은 최대 6명까지 추가할 수 있어요');
    }
  }

  Future<void> _editMember(
    BuildContext context,
    WidgetRef ref,
    RoomMember member, {
    required bool markAttending,
  }) {
    return showLocalMemberEditDialog(
      context,
      member: member,
      markAttending: markAttending,
      onSave: (update) async {
        ref.read(testerRoomProvider.notifier).updateMember(member.uid, update);
      },
      onDelete: () async {
        ref.read(testerRoomProvider.notifier).removeMember(member.uid);
      },
    );
  }

  void _findMidpoint(BuildContext context, WidgetRef ref, Room room) {
    final targets = room.midpointTargets;
    if (targets.length < Room.minMidpointTargets) {
      _snack(context, '위치를 입력하고 참석한 사람이 2명 이상 필요해요');
      return;
    }

    ref.read(placeOriginsProvider.notifier).show([
      for (final member in targets)
        MidpointOrigin(
          uid: member.uid,
          name: member.name,
          lat: member.lat!,
          lng: member.lng!,
          transportMode: member.transport.code,
        ),
    ]);
    // 같은 조합으로 닫았다 다시 찾아도 결과 화면을 새로 시작한다. 서버 캐시가 있으면
    // 실제 지도 API 호출은 소모하지 않는다.
    ref.invalidate(midpointResultProvider);
    ref.read(midpointOpenProvider.notifier).open();
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final state = ref.watch(testerRoomProvider);
    final room = state.room;
    final full = room.members.length >= RoomRepository.maxParticipants;

    return LayoutBuilder(
      builder: (context, constraints) => Column(
        children: [
          // 접힌 시트에서는 참여자 카드와 계산 버튼을 우선한다. 인원 추가는 시트를
          // 반 이상 열면 나타난다 — 고정 줄을 모두 남기면 카드가 30px 아래로 눌려
          // 이름·위치·참석 세 줄이 넘친다.
          if (constraints.maxHeight >= 200)
            Padding(
              padding: const EdgeInsets.fromLTRB(
                AppSpacing.md,
                AppSpacing.sm,
                AppSpacing.md,
                0,
              ),
              child: Row(
                children: [
                  Text(
                    '가상 참여자 ${room.members.length}/${RoomRepository.maxParticipants}',
                    style: AppTypography.caption.copyWith(
                      color: AppColors.unselected,
                    ),
                  ),
                  const Spacer(),
                  TextButton.icon(
                    key: const Key('tester-add-member'),
                    onPressed: full ? null : () => _addMember(context, ref),
                    icon: const Icon(Icons.person_add_alt_1, size: 18),
                    label: const Text('인원 추가'),
                    style: TextButton.styleFrom(
                      foregroundColor: AppColors.selected,
                    ),
                  ),
                ],
              ),
            ),
          Expanded(
            child: Align(
              alignment: Alignment.topCenter,
              child: SizedBox(
                height: RoomMemberCard.listHeight,
                child: room.members.isEmpty
                    ? Center(
                        child: Text(
                          '인원을 추가해 테스트를 시작해 주세요',
                          style: AppTypography.body.copyWith(
                            color: AppColors.unselected,
                          ),
                        ),
                      )
                    : ListView.separated(
                        scrollDirection: Axis.horizontal,
                        padding: const EdgeInsets.symmetric(
                          horizontal: AppSpacing.md,
                          vertical: AppSpacing.sm,
                        ),
                        itemCount: room.members.length,
                        separatorBuilder: (_, _) =>
                            const SizedBox(width: AppSpacing.sm),
                        itemBuilder: (context, index) {
                          final member = room.members[index];
                          return RoomMemberCard(
                            member: member,
                            checked: member.checked,
                            active: true,
                            slot: index,
                            isMe: true,
                            onToggle: () => member.checked
                                ? ref
                                      .read(testerRoomProvider.notifier)
                                      .setChecked(member.uid, false)
                                : _editMember(
                                    context,
                                    ref,
                                    member,
                                    markAttending: true,
                                  ),
                            onAction: () => _editMember(
                              context,
                              ref,
                              member,
                              markAttending: !member.checked,
                            ),
                          );
                        },
                      ),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              AppSpacing.md,
              AppSpacing.sm,
              AppSpacing.md,
              AppSpacing.md,
            ),
            child: Column(
              children: [
                if (constraints.maxHeight >= 220) ...[
                  Text(
                    '앱의 일일 횟수 제한 없이 반복 계산할 수 있어요',
                    style: AppTypography.caption.copyWith(
                      fontSize: 12,
                      color: AppColors.unselected,
                    ),
                  ),
                  const SizedBox(height: AppSpacing.xs),
                ],
                SizedBox(
                  width: double.infinity,
                  height: 52,
                  child: FilledButton(
                    key: const Key('tester-find-midpoint'),
                    onPressed: () => _findMidpoint(context, ref, room),
                    style: FilledButton.styleFrom(
                      backgroundColor: AppColors.brandPoint,
                      foregroundColor: AppColors.selected,
                      elevation: 0,
                      side: const BorderSide(color: AppColors.selected),
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(14),
                      ),
                    ),
                    child: const Text(
                      '중간지점 찾기 · 테스트 전용',
                      style: AppTypography.button,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
