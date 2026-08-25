import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../theme/app_colors.dart';
import '../../theme/app_spacing.dart';
import '../../theme/app_typography.dart';
import 'room_models.dart';
import 'room_write_service.dart';

/// 약속 이름과 날짜·시간을 정한다. 기존 약속을 바꾸는 경우도 새 약속으로 취급해
/// 참여자 전원의 참석 상태를 초기화한다([RoomWriteService.setMeeting]).
Future<void> showMeetingDialog(BuildContext context, {required Room room}) {
  return showDialog<void>(
    context: context,
    builder: (context) => _MeetingDialog(room: room),
  );
}

class _MeetingDialog extends ConsumerStatefulWidget {
  const _MeetingDialog({required this.room});

  final Room room;

  @override
  ConsumerState<_MeetingDialog> createState() => _MeetingDialogState();
}

class _MeetingDialogState extends ConsumerState<_MeetingDialog> {
  late final TextEditingController _nameController;
  late DateTime _startsAt;
  bool _saving = false;
  String? _error;

  bool get _editing => widget.room.hasMeeting;
  String get _name => _nameController.text.trim();

  @override
  void initState() {
    super.initState();
    final now = DateTime.now();
    final nextHour = DateTime(
      now.year,
      now.month,
      now.day,
      now.hour,
    ).add(const Duration(hours: 1));
    _startsAt = widget.room.meetingAt?.toLocal() ?? nextHour;
    _nameController = TextEditingController(
      text: widget.room.meetingName ?? '',
    );
  }

  @override
  void dispose() {
    _nameController.dispose();
    super.dispose();
  }

  bool get _canSave => !_saving && _name.isNotEmpty && _name.length <= 40;

  Future<void> _pickDate() async {
    final today = DateUtils.dateOnly(DateTime.now());
    final lastDate = DateTime(today.year + 2, today.month, today.day);
    final current = DateUtils.dateOnly(_startsAt);
    final initialDate = current.isBefore(today)
        ? today
        : (current.isAfter(lastDate) ? lastDate : current);
    final picked = await showDatePicker(
      context: context,
      initialDate: initialDate,
      firstDate: today,
      lastDate: lastDate,
    );
    if (picked == null || !mounted) return;
    setState(() {
      _startsAt = DateTime(
        picked.year,
        picked.month,
        picked.day,
        _startsAt.hour,
        _startsAt.minute,
      );
      _error = null;
    });
  }

  Future<void> _pickTime() async {
    final picked = await showTimePicker(
      context: context,
      initialTime: TimeOfDay.fromDateTime(_startsAt),
    );
    if (picked == null || !mounted) return;
    setState(() {
      _startsAt = DateTime(
        _startsAt.year,
        _startsAt.month,
        _startsAt.day,
        picked.hour,
        picked.minute,
      );
      _error = null;
    });
  }

  Future<void> _save() async {
    if (!_canSave) return;
    if (!_startsAt.isAfter(DateTime.now())) {
      setState(() => _error = '현재 이후의 날짜와 시간을 선택해주세요.');
      return;
    }

    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await ref
          .read(roomWriteServiceProvider)
          .setMeeting(roomId: widget.room.id, name: _name, startsAt: _startsAt);
      if (!mounted) return;
      Navigator.of(context).pop();
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = '약속을 저장하지 못했어요. 연결을 확인하고 다시 시도해주세요.';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final localizations = MaterialLocalizations.of(context);
    final date = localizations.formatMediumDate(_startsAt);
    final time = localizations.formatTimeOfDay(
      TimeOfDay.fromDateTime(_startsAt),
    );

    return Dialog(
      backgroundColor: AppColors.surface,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(AppSpacing.lg),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(_editing ? '약속 변경' : '약속 만들기', style: AppTypography.title),
            const SizedBox(height: AppSpacing.md),
            TextField(
              controller: _nameController,
              autofocus: !_editing,
              maxLength: 40,
              textInputAction: TextInputAction.done,
              onChanged: (_) => setState(() {}),
              onSubmitted: (_) => _save(),
              decoration: const InputDecoration(
                labelText: '약속 이름',
                hintText: '예: 홍대에서 저녁',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: AppSpacing.sm),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton.icon(
                    key: const Key('meeting-date-button'),
                    onPressed: _saving ? null : _pickDate,
                    icon: const Icon(Icons.calendar_today_outlined, size: 18),
                    label: Text(date),
                  ),
                ),
                const SizedBox(width: AppSpacing.sm),
                Expanded(
                  child: OutlinedButton.icon(
                    key: const Key('meeting-time-button'),
                    onPressed: _saving ? null : _pickTime,
                    icon: const Icon(Icons.schedule_outlined, size: 18),
                    label: Text(time),
                  ),
                ),
              ],
            ),
            if (_editing) ...[
              const SizedBox(height: AppSpacing.sm),
              Text(
                '약속을 변경하면 모든 사람이 다시 미참석으로 바뀌어요.',
                style: AppTypography.caption.copyWith(
                  color: AppColors.unselected,
                ),
              ),
            ],
            if (_error != null) ...[
              const SizedBox(height: AppSpacing.sm),
              Text(
                _error!,
                style: AppTypography.caption.copyWith(color: AppColors.error),
              ),
            ],
            const SizedBox(height: AppSpacing.lg),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: _saving
                        ? null
                        : () => Navigator.of(context).pop(),
                    child: const Text('취소'),
                  ),
                ),
                const SizedBox(width: AppSpacing.sm),
                Expanded(
                  child: FilledButton(
                    onPressed: _canSave ? _save : null,
                    child: _saving
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : Text(_editing ? '변경하기' : '만들기'),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
