import {
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  Presentation,
  type LucideIcon,
} from 'lucide-react';
import { fileKind, type FileKind } from './file-kind';

const icons: Record<FileKind, LucideIcon> = {
  folder: Folder,
  image: FileImage,
  video: FileVideo,
  audio: FileAudio,
  pdf: FileText,
  document: FileText,
  spreadsheet: FileSpreadsheet,
  presentation: Presentation,
  archive: FileArchive,
  code: FileCode,
  markdown: FileText,
  text: FileText,
  other: File,
};

/** A Drive item's icon, shaped and coloured by its kind (drive.css colours it from data-kind). */
export function FileIcon({
  item,
  size = 18,
}: {
  item: { kind: 'folder' | 'file'; name: string };
  size?: number;
}) {
  const kind = fileKind(item);
  const Icon = icons[kind];
  return <Icon size={size} aria-hidden="true" className="drive-file-icon" data-kind={kind} />;
}
