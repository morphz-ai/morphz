import { FileCheck, FileText, FolderOpen } from "lucide-react";

const fileIcons = {
  file: FileText,
  folder: FolderOpen,
  uploaded: FileCheck,
};

export function MessageFileLabel({
  name,
  kind,
}: {
  name: string;
  kind: keyof typeof fileIcons;
}) {
  const Icon = fileIcons[kind];
  return (
    <>
      <Icon data-file-kind={kind} aria-hidden="true" />
      <span className="message-file-name" dir="auto" title={name}>
        {name}
      </span>
    </>
  );
}
