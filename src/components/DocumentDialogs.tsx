import { RecordPreviewText } from "@/components/RecordPreviewText";
import { RecordTagPicker } from "@/components/RecordTagPicker";
import { serializeRecordTags } from "@/lib/record-tags";
import { recordSource } from "@/lib/record-source";
import { epicPreview } from "@/lib/epic-preview";
import { useEffect, useState, type FormEvent } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { grantRequest, uploadDocument, viewDocument, type GrantRecord } from "@/lib/grant-api";

const fieldClass = "w-full rounded-md border border-line bg-surface2 p-2 text-sm";

export function UploadDocumentDialog({
  open,
  onOpenChange,
  demoUser,
  onUploaded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  demoUser: string;
  onUploaded: () => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!file || busy) return;
    if (!file.size || file.size > 10 * 1024 * 1024) {
      setError("Choose a non-empty document up to 10 MB.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await uploadDocument(file, serializeRecordTags(tags), demoUser);
      onUploaded();
      onOpenChange(false);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Upload failed. Please try again.";
      setError(
        /encrypted document store|DOCUMENT_STORAGE_BACKEND/i.test(message)
          ? `${message} Unlock still worked — the API storage backend must be hippius or local.`
          : message,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!busy) onOpenChange(value);
      }}
    >
      <DialogContent
        className="max-h-[90vh] overflow-y-auto border-line bg-ink text-tx"
        onEscapeKeyDown={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest('[data-tag-picker-open="true"]')
          )
            event.preventDefault();
        }}
      >
        <DialogTitle>Upload document</DialogTitle>
        <DialogDescription>
          Choose a PDF, PNG, JPEG, or text file up to 10 MB. Unlock your vault first. New documents
          are encrypted in your browser; only you can view them until you share access.
        </DialogDescription>
        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-2">
            <label htmlFor="document-file">Document</label>
            <input
              id="document-file"
              type="file"
              accept=".pdf,.png,.jpg,.jpeg,.txt"
              required
              disabled={busy}
              className={fieldClass}
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            />
          </div>
          <RecordTagPicker value={tags} onChange={setTags} disabled={busy} />
          <p className="text-xs text-mut">
            Categories are optional organization labels. They accompany record metadata visible to
            the server and authorized recipients; they do not change sharing permissions.
          </p>
          {error && (
            <p role="alert" className="text-sm text-red-400">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={busy || !file}
            className="rounded-lg gradient-aurora px-4 py-2 text-sm font-semibold text-ink disabled:opacity-50"
          >
            {busy ? "Uploading…" : "Upload document"}
          </button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DocumentViewer({
  record,
  demoUser,
  onClose,
}: {
  record: GrantRecord & { ownerId?: string };
  demoUser: string;
  onClose: () => void;
}) {
  const source = recordSource(record);
  const [canDownload, setCanDownload] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState("");
  async function download() {
    setDownloading(true);
    setDownloadError("");
    try {
      // Fetch again so revocation and permission changes are checked on each download.
      const blob = await viewDocument(record.id, demoUser, new AbortController().signal, {
        download: true,
        ownerId,
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = record.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) {
      setDownloadError(cause instanceof Error ? cause.message : "Download failed.");
    } finally {
      setDownloading(false);
    }
  }
  const [preview, setPreview] = useState<{
    url: string;
    type: string;
    text?: string | undefined;
  } | null>(null);
  const [error, setError] = useState("");
  const ownerId = record.owner_id || record.ownerId;
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    setCanDownload(false);
    setPreview(null);
    setError("");
    setDownloadError("");
    async function load() {
      const permission = await grantRequest<{ level: string }>(
        `/records/${encodeURIComponent(record.id)}/permission`,
        demoUser,
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      setCanDownload(permission.level === "download");
      const blob = await viewDocument(record.id, demoUser, controller.signal, {
        ownerId,
      });
      const type = blob.type.split(";")[0] ?? "";
      if (!["application/pdf", "image/png", "image/jpeg", "text/plain"].includes(type)) {
        throw new Error("This document type cannot be previewed.");
      }
      const text = type === "text/plain" ? await blob.text() : undefined;
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setPreview({
        url,
        type,
        text: text && source === "epic" ? epicPreview(text) : text,
      });
    }
    void load().catch((cause: unknown) => {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : "Could not open document.");
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [record.id, source, ownerId, demoUser]);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] max-w-5xl overflow-y-auto border-line bg-ink text-tx">
        <DialogTitle className="break-words pr-6">{record.name}</DialogTitle>
        <DialogDescription>
          {canDownload ? "View and download a copy" : "Record preview"}
        </DialogDescription>
        <dl className="grid gap-3 rounded-lg border border-line bg-surface2 p-4 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-mut">Source</dt>
            <dd>{recordSource(record) === "epic" ? "Epic" : "MediLink"}</dd>
          </div>
          <div>
            <dt className="text-mut">Record type</dt>
            <dd>{record.kind || "Not provided"}</dd>
          </div>
          <div>
            <dt className="text-mut">Saved date</dt>
            <dd>
              {record.created_at && Number.isFinite(Date.parse(record.created_at))
                ? new Date(record.created_at).toLocaleDateString()
                : "Not provided"}
            </dd>
          </div>
          <div className="sm:col-span-3">
            <dt className="mb-1 text-mut">Tags</dt>
            <dd className="flex flex-wrap gap-2">
              {record.tags?.length
                ? record.tags.map((tag, index) => (
                    <span
                      key={`${tag}-${index}`}
                      className="rounded-full border border-line px-2 py-1 text-xs"
                    >
                      {tag}
                    </span>
                  ))
                : "No tags assigned"}
            </dd>
          </div>
        </dl>
        {canDownload && (
          <button
            disabled={downloading || !preview}
            onClick={() => void download()}
            className="rounded border border-line px-4 py-2 disabled:opacity-50"
          >
            {downloading ? "Downloading…" : "Download record"}
          </button>
        )}
        {downloadError && (
          <p role="alert" className="text-red-400">
            {downloadError}
          </p>
        )}
        {error ? (
          <p role="alert" className="text-red-400">
            {error} Refresh the record list to check your current access, then try opening it again.
          </p>
        ) : !preview ? (
          <p role="status">Checking access and loading document…</p>
        ) : preview.type === "text/plain" ? (
          <div className="max-h-[55vh] overflow-auto rounded-lg bg-white p-5 text-slate-900 sm:p-6">
            <RecordPreviewText text={preview.text ?? ""} />
          </div>
        ) : preview.type.startsWith("image/") ? (
          <img src={preview.url} alt={record.name} className="h-[55vh] w-full object-contain" />
        ) : (
          <iframe
            title={record.name}
            src={`${preview.url}#toolbar=0`}
            className="h-[55vh] w-full rounded bg-white"
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
