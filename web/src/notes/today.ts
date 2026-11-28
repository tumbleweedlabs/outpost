import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { useEffect } from 'react';
import { openTodayRequest } from './api';

export function useToday(userID: string) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const today = useMutation({
    mutationFn: openTodayRequest,
    onSuccess: (note) => {
      void queryClient.invalidateQueries({ queryKey: ['notes', userID] });
      void queryClient.invalidateQueries({ queryKey: ['drive', userID] });
      void navigate({ to: '/notes/$noteId', params: { noteId: note.id }, search: {} });
    },
  });
  const { reset } = today;
  useEffect(() => { reset(); }, [pathname, reset]);
  return today;
}
