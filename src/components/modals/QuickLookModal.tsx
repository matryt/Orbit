import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrbitFields, useOrbitStore } from '../../store/useOrbitStore';
import { FileIcon } from '../explorer/FileIcon';
import { formatBytes, formatDate } from '../../lib/utils';
import { storageApi } from '../../services/storageApi';
import { X, Copy, Loader2, Folder } from 'lucide-react';
import { errorMessage } from '../../i18n/errors';
import { imageMimeType, MAX_IMAGE_PREVIEW_BYTES } from '../../lib/imagePreview';

export const QuickLookModal: React.FC = () => {
  const { quickLookFile, setQuickLookFile, activeProfileId, activePane } = useOrbitFields(
    'quickLookFile',
    'setQuickLookFile',
    'activeProfileId',
    'activePane',
  );
  const locale = useOrbitStore((s) => s.resolvedLanguage);
  const { t } = useTranslation('modals');
  const [content, setContent] = useState<string>('');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  /** Why an image is not shown. */
  const [imageError, setImageError] = useState<string | null>(null);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || (e.code === 'Space' && quickLookFile)) {
        e.preventDefault();
        setQuickLookFile(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [quickLookFile, setQuickLookFile]);

  useEffect(() => {
    setImageUrl(null);
    setImageError(null);
    setIsLoading(false);
    if (!quickLookFile) {
      setContent('');
      return;
    }

    if (quickLookFile.is_dir) {
      setContent(
        t('quickLook.folderDetails', {
          name: quickLookFile.name,
          path: quickLookFile.path,
          permissions: quickLookFile.permissions || 'drwxr-xr-x',
        })
      );
      return;
    }

    let isCancelled = false;

    const mimeType = imageMimeType(quickLookFile.name);
    if (mimeType) {
      const tooLarge = t('quickLook.imageTooLarge', { max: formatBytes(MAX_IMAGE_PREVIEW_BYTES) });
      if (quickLookFile.size > MAX_IMAGE_PREVIEW_BYTES) {
        setImageError(tooLarge);
        return;
      }
      let url: string | null = null;
      setIsLoading(true);
      storageApi
        .readPreviewBytes(activePane === 'local' ? null : activeProfileId, quickLookFile.path, MAX_IMAGE_PREVIEW_BYTES)
        .then((bytes) => {
          if (isCancelled) return;
          // The listed size may be that of a link: a full buffer means the image was cut.
          if (bytes.byteLength >= MAX_IMAGE_PREVIEW_BYTES) {
            setImageError(tooLarge);
          } else {
            // Only ever shown by an <img>, where an SVG can neither run scripts nor load anything.
            url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
            setImageUrl(url);
          }
          setIsLoading(false);
        })
        .catch((err) => {
          if (isCancelled) return;
          setImageError(errorMessage(err));
          setIsLoading(false);
        });
      return () => {
        isCancelled = true;
        if (url) URL.revokeObjectURL(url);
      };
    }

    setIsLoading(true);

    const readPromise =
      activePane === 'local'
        ? storageApi.readLocalPreview(quickLookFile.path)
        : storageApi.readPreview(activeProfileId, quickLookFile.path);

    readPromise
      .then((res) => {
        if (!isCancelled) {
          setContent(res);
          setIsLoading(false);
        }
      })
      .catch((err) => {
        if (!isCancelled) {
          const errMsg = errorMessage(err);
          setContent(t('quickLook.previewError', { error: errMsg }));
          setIsLoading(false);
        }
      });

    return () => {
      isCancelled = true;
    };
  }, [quickLookFile, activeProfileId]);

  if (!quickLookFile) return null;

  const isImage = !quickLookFile.is_dir && imageMimeType(quickLookFile.name) !== null;

  return (
    <div
      onClick={() => setQuickLookFile(null)}
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-md flex items-center justify-center p-6 animate-in fade-in duration-150"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl bg-surface-elevated border border-border-light rounded-xl shadow-2xl flex flex-col overflow-hidden max-h-[80vh]"
      >
        {/* Header */}
        <div className="h-12 px-4 border-b border-border-subtle flex items-center justify-between bg-surface-muted/60 select-none">
          <div className="flex items-center gap-2.5 min-w-0">
            <FileIcon name={quickLookFile.name} isDir={quickLookFile.is_dir} className="w-5 h-5" />
            <div className="min-w-0">
              <h3 className="text-xs font-semibold text-fg truncate leading-tight">
                {quickLookFile.name}
              </h3>
              <p className="text-[10px] text-fg-subtle font-mono">
                {quickLookFile.is_dir ? t('quickLook.folder') : formatBytes(quickLookFile.size)} • {formatDate(quickLookFile.modified_at, undefined, locale)}
                {quickLookFile.owner && ` • ${quickLookFile.owner}${quickLookFile.group ? `:${quickLookFile.group}` : ''}`}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {!quickLookFile.is_dir && !isImage && (
              <button
                onClick={() => {
                  navigator.clipboard.writeText(content);
                }}
                className="p-1.5 rounded-md hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
                title={t('quickLook.copyContent')}
              >
                <Copy className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              onClick={() => setQuickLookFile(null)}
              className="p-1.5 rounded-md hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
              title={t('quickLook.closeTitle')}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Content Preview */}
        <div className="flex-1 overflow-auto p-4 bg-surface-inset font-mono text-xs text-fg-secondary">
            {
              isLoading?(
            <div className = "h-48 flex items-center justify-center gap-2 text-fg-muted" >
              <Loader2 className="w-4 h-4 animate-spin text-sky-500 dark:text-sky-400" />
              <span>{t('quickLook.loading')}</span>
            </div>
        ) : quickLookFile.is_dir ? (
        <div className="flex flex-col items-center justify-center p-8 bg-surface-elevated/70 dark:bg-black/30 rounded-lg border border-border-subtle">
          <Folder className="w-12 h-12 text-amber-500 dark:text-amber-400 fill-amber-500/20 dark:fill-amber-400/20 mb-3" />
          <p className="text-fg-secondary text-sm font-sans font-medium">{quickLookFile.name}</p>
          <span className="text-[11px] text-fg-subtle font-mono mt-1">{quickLookFile.path}</span>
        </div>
        ) : isImage && imageUrl && !imageError ? (
        <img
          src={imageUrl}
          alt={quickLookFile.name}
          onError={() => setImageError(t('quickLook.imageUnsupported'))}
          className="block mx-auto max-w-full max-h-[calc(80vh-7rem)] object-contain"
        />
        ) : isImage ? (
        <div className="flex flex-col items-center justify-center p-8 bg-surface-elevated/70 dark:bg-black/30 rounded-lg border border-border-subtle">
          <div className="w-32 h-32 rounded-lg bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-500 dark:text-indigo-400 font-sans mb-3">
            <FileIcon name={quickLookFile.name} isDir={false} className="w-12 h-12" />
          </div>
          <p className="text-fg-muted text-xs font-sans">{quickLookFile.name}</p>
          <span className="text-[11px] text-fg-subtle mt-1 font-sans text-center">{imageError}</span>
        </div>
        ) : (
        <pre className="whitespace-pre-wrap leading-relaxed select-text font-mono text-[12px] text-fg-secondary">
          <code>{content}</code>
        </pre>
          )}
      </div>

      {/* Footer info */}
      <div className="h-8 px-4 border-t border-border-subtle bg-surface-muted/40 flex items-center justify-between text-[11px] text-fg-subtle font-mono select-none">
        <span className="truncate">{quickLookFile.path}</span>
        <span>{t('quickLook.pressSpaceToClose')}</span>
      </div>
    </div>
    </div >
  );
};
