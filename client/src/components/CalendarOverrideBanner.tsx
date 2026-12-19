import React from 'react';
import { Alert, Text } from '@mantine/core';
import { CalendarDays } from 'lucide-react';

export interface CalendarOverrideLike {
  day_type?: string;
  dayType?: string;
  title?: string;
  description?: string | null;
  is_school_day?: number | boolean;
  isSchoolDay?: boolean;
  timetable_day_override?: string | null;
  timetableDayOverride?: string | null;
}

interface CalendarOverrideBannerProps {
  override: CalendarOverrideLike | null | undefined;
  mode?: 'attendance' | 'report';
  compact?: boolean;
}

const OVERRIDE_META: Record<string, { label: string; color: string }> = {
  holiday: { label: 'Holiday', color: 'red' },
  exam_day: { label: 'Exam Day', color: 'indigo' },
  special_school_day: { label: 'Special School Day', color: 'teal' },
  other_override: { label: 'Calendar Override', color: 'orange' }
};

export const CalendarOverrideBanner: React.FC<CalendarOverrideBannerProps> = ({
  override,
  mode = 'attendance',
  compact = false
}) => {
  const dayType = override?.dayType ?? override?.day_type;
  const title = override?.title;
  if (!dayType || !title) {
    return null;
  }

  const isSchoolDay =
    override?.isSchoolDay !== undefined
      ? Boolean(override.isSchoolDay)
      : Boolean(override?.is_school_day);
  const timetableDayOverride =
    override?.timetableDayOverride ?? override?.timetable_day_override;
  const description = override?.description;

  const meta = OVERRIDE_META[dayType] || OVERRIDE_META.other_override;
  const timetableNote = timetableDayOverride
    ? ` Following the ${timetableDayOverride.charAt(0).toUpperCase() + timetableDayOverride.slice(1)} bell timetable.`
    : '';

  let message: string;
  if (!isSchoolDay) {
    message =
      mode === 'report'
        ? 'School is marked closed on this date in the Yearly School Calendar.'
        : 'School is marked closed on this date in the Yearly School Calendar. Roll-call remains available if a makeup or special session is recorded.';
  } else if (dayType === 'exam_day') {
    message =
      mode === 'report'
        ? `Exam Day schedule.${timetableNote}`
        : `School is open today for exam sessions. Student attendance roll-call is active, while classroom status tracking is paused during exams.${timetableNote}`;
  } else {
    message =
      mode === 'report'
        ? `School operated under a calendar override on this date.${timetableNote}`
        : `School is open on this date under a calendar override.${timetableNote}`;
  }

  return (
    <Alert
      icon={<CalendarDays size={compact ? 16 : 18} />}
      title={`${meta.label}: ${title}`}
      color={meta.color}
      radius="md"
    >
      <Text size={compact ? 'xs' : 'sm'}>
        {message}
        {description ? ` ${description}` : ''}
      </Text>
    </Alert>
  );
};
