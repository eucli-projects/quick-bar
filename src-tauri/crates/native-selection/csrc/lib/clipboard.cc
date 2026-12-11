/**
 * Clipboard utility functions for text selection hook
 *
 * Copyright (c) 2025 0xfullex (https://github.com/0xfullex/selection-hook)
 * Licensed under the MIT License
 */

#include "clipboard.h"

#include <vector>

namespace
{
/** Windows standard clipboard ignore-marker format names. */
constexpr wchar_t kExcludeClipboardContentFromMonitorProcessing[] =
    L"ExcludeClipboardContentFromMonitorProcessing";
constexpr wchar_t kCanIncludeInClipboardHistory[] = L"CanIncludeInClipboardHistory";
constexpr wchar_t kCanUploadToCloudClipboard[] = L"CanUploadToCloudClipboard";

struct IgnoreMarkerFormats
{
    UINT excludeFromMonitor = 0;
    UINT canIncludeInHistory = 0;
    UINT canUploadToCloud = 0;
};

/** Registered ignore-marker format IDs (registration is process-wide and stable). */
const IgnoreMarkerFormats &GetIgnoreMarkerFormats()
{
    static const IgnoreMarkerFormats formats = {
        RegisterClipboardFormatW(kExcludeClipboardContentFromMonitorProcessing),
        RegisterClipboardFormatW(kCanIncludeInClipboardHistory),
        RegisterClipboardFormatW(kCanUploadToCloudClipboard),
    };
    return formats;
}

bool IsIgnoreMarkerFormat(UINT format)
{
    if (format == 0)
        return false;
    const IgnoreMarkerFormats &markers = GetIgnoreMarkerFormats();
    return format == markers.excludeFromMonitor || format == markers.canIncludeInHistory ||
           format == markers.canUploadToCloud;
}

bool BackupContainsFormat(const ClipboardBackup &backup, UINT format)
{
    for (const auto &entry : backup.formats)
    {
        if (entry.format == format)
            return true;
    }
    return false;
}

/**
 * Attach one standard ignore marker to the open clipboard.
 * The clipboard owner must hold the clipboard open for the whole call.
 */
void SetIgnoreMarkerData(UINT format, SIZE_T size)
{
    if (format == 0)
        return;
    HGLOBAL handle = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, size);
    if (!handle)
        return;
    if (SetClipboardData(format, handle) == nullptr)
        GlobalFree(handle);
}
}  // namespace

ClipboardPeekGuard::ClipboardPeekGuard()
    : handle_(CreateEventW(nullptr, TRUE, FALSE, kClipboardPeekEventName))
{
    if (handle_)
        SetEvent(handle_);
}

ClipboardPeekGuard::~ClipboardPeekGuard()
{
    if (!handle_)
        return;
    // Give concurrent clipboard listeners a brief moment to observe the signal
    // before the transaction ends and the event is reset.
    Sleep(15);
    ResetEvent(handle_);
    CloseHandle(handle_);
    handle_ = nullptr;
}

/**
 * Check if a clipboard format should be skipped during backup.
 *
 * Skipped categories:
 * - Synthesized formats: Windows auto-generates these from other formats
 * - Non-backupable formats: handle is not HGLOBAL or always NULL
 * - Private formats: handle type is application-defined, unsafe to GlobalLock
 */
static bool IsSkippedFormat(UINT format)
{
    switch (format)
    {
        // Synthesized from CF_UNICODETEXT
        case CF_TEXT:
        case CF_OEMTEXT:
        case CF_LOCALE:
        // Synthesized from CF_DIB
        case CF_BITMAP:
        case CF_PALETTE:
        // Synthesized from CF_ENHMETAFILE
        case CF_METAFILEPICT:
        // Handle is always NULL
        case CF_OWNERDISPLAY:
            return true;
        default:
            break;
    }

    // CF_DSP* display formats (for clipboard viewers only, non-standard handles)
    if (format == CF_DSPTEXT || format == CF_DSPBITMAP || format == CF_DSPMETAFILEPICT || format == CF_DSPENHMETAFILE)
        return true;

    // Private format range: handle type is application-defined, cannot safely GlobalLock
    if (format >= CF_PRIVATEFIRST && format <= CF_PRIVATELAST)
        return true;

    // GDI object range: extremely rare, system does not auto-free on EmptyClipboard
    if (format >= CF_GDIOBJFIRST && format <= CF_GDIOBJLAST)
        return true;

    // Windows standard ignore markers. They are written by RestoreClipboard on
    // purpose and must never be backed up as business data, otherwise a marker
    // left by an earlier transaction would persist and keep being re-applied.
    if (IsIgnoreMarkerFormat(format))
        return true;

    return false;
}

/**
 * Reads text from clipboard
 * @param content [out] The string to store clipboard content
 * @param isClipboardOpened If true, assumes clipboard is already opened
 * @return true if successful, false otherwise
 */
bool ReadClipboard(std::wstring &content, bool isClipboardOpened)
{
    if (!isClipboardOpened && !OpenClipboard(nullptr))
        return false;

    bool success = false;
    HANDLE hData = GetClipboardData(CF_UNICODETEXT);
    if (hData)
    {
        // Handle Unicode text (most common)
        wchar_t *pText = static_cast<wchar_t *>(GlobalLock(hData));
        if (pText)
        {
            content = pText;
            GlobalUnlock(hData);
            success = true;
        }
    }
    else
    {
        // Fallback to CF_TEXT if CF_UNICODETEXT is not available
        hData = GetClipboardData(CF_TEXT);
        if (hData)
        {
            char *pText = static_cast<char *>(GlobalLock(hData));
            if (pText)
            {
                // Convert ANSI text to wide string
                int length = MultiByteToWideChar(CP_ACP, 0, pText, -1, nullptr, 0);
                if (length > 0)
                {
                    std::vector<wchar_t> buffer(length);
                    MultiByteToWideChar(CP_ACP, 0, pText, -1, buffer.data(), length);
                    content = buffer.data();
                    success = true;
                }
                GlobalUnlock(hData);
            }
        }
    }

    if (!isClipboardOpened)
        CloseClipboard();

    return success;
}

/**
 * Writes text to clipboard
 * @param content The string to write to clipboard
 * @return true if successful, false otherwise
 */
bool WriteClipboard(const std::wstring &content)
{
    if (!OpenClipboard(nullptr))
        return false;

    EmptyClipboard();
    bool success = false;

    if (!content.empty())
    {
        size_t size = (content.size() + 1) * sizeof(wchar_t);
        HANDLE hData = GlobalAlloc(GMEM_MOVEABLE, size);
        if (hData)
        {
            wchar_t *pText = static_cast<wchar_t *>(GlobalLock(hData));
            if (pText)
            {
                memcpy(pText, content.c_str(), size);
                GlobalUnlock(hData);
                if (SetClipboardData(CF_UNICODETEXT, hData) != nullptr)
                {
                    success = true;
                }
                else
                {
                    GlobalFree(hData);
                }
            }
            else
            {
                GlobalFree(hData);
            }
        }
    }

    CloseClipboard();
    return success;
}

/**
 * Backs up ALL clipboard formats into a ClipboardBackup structure.
 * Iterates all formats via EnumClipboardFormats, skipping synthesized and
 * non-backupable formats. CF_ENHMETAFILE gets special handling via
 * GetEnhMetaFileBits since it uses HENHMETAFILE instead of HGLOBAL.
 */
bool BackupClipboard(ClipboardBackup &backup, bool isClipboardOpened)
{
    backup.formats.clear();
    backup.isEmpty = true;

    if (!isClipboardOpened && !OpenClipboard(nullptr))
        return false;

    if (CountClipboardFormats() == 0)
    {
        if (!isClipboardOpened)
            CloseClipboard();
        return true;  // Success, but clipboard was empty
    }

    backup.isEmpty = false;

    UINT format = 0;
    while ((format = EnumClipboardFormats(format)) != 0)
    {
        if (IsSkippedFormat(format))
            continue;

        // CF_ENHMETAFILE uses HENHMETAFILE, not HGLOBAL
        if (format == CF_ENHMETAFILE)
        {
            HENHMETAFILE hEmf = static_cast<HENHMETAFILE>(GetClipboardData(CF_ENHMETAFILE));
            if (!hEmf)
                continue;

            UINT emfSize = GetEnhMetaFileBits(hEmf, 0, nullptr);
            if (emfSize == 0)
                continue;

            ClipboardFormatEntry entry;
            entry.format = CF_ENHMETAFILE;
            entry.dataSize = emfSize;
            entry.data.resize(emfSize);
            GetEnhMetaFileBits(hEmf, emfSize, entry.data.data());
            backup.formats.push_back(std::move(entry));
            continue;
        }

        // Generic HGLOBAL path for all other formats
        HANDLE hData = GetClipboardData(format);
        if (!hData)
            continue;

        SIZE_T dataSize = GlobalSize(hData);
        if (dataSize == 0)
            continue;  // Non-HGLOBAL handle returns 0, safely skip

        void *pData = GlobalLock(hData);
        if (!pData)
            continue;

        ClipboardFormatEntry entry;
        entry.format = format;
        entry.dataSize = dataSize;
        entry.data.resize(dataSize);
        memcpy(entry.data.data(), pData, dataSize);
        GlobalUnlock(hData);

        backup.formats.push_back(std::move(entry));
    }

    if (!isClipboardOpened)
        CloseClipboard();

    return true;
}

/**
 * Restores all clipboard formats from a ClipboardBackup structure.
 * Calls EmptyClipboard first, then sets each backed-up format.
 * CF_ENHMETAFILE is restored via SetEnhMetaFileBits.
 * On SetClipboardData failure, the allocated handle is freed by us.
 */
bool RestoreClipboard(const ClipboardBackup &backup)
{
    if (!backup.HasData())
        return true;  // Nothing to restore

    if (!OpenClipboard(nullptr))
        return false;

    EmptyClipboard();

    for (const auto &entry : backup.formats)
    {
        // CF_ENHMETAFILE uses HENHMETAFILE, not HGLOBAL
        if (entry.format == CF_ENHMETAFILE)
        {
            HENHMETAFILE hEmf = SetEnhMetaFileBits(static_cast<UINT>(entry.dataSize), entry.data.data());
            if (hEmf)
            {
                if (SetClipboardData(CF_ENHMETAFILE, hEmf) == nullptr)
                {
                    DeleteEnhMetaFile(hEmf);  // Not GlobalFree -- this is a GDI handle
                }
            }
            continue;
        }

        // Generic HGLOBAL path
        HGLOBAL hData = GlobalAlloc(GMEM_MOVEABLE, entry.dataSize);
        if (!hData)
            continue;

        void *pDest = GlobalLock(hData);
        if (!pDest)
        {
            GlobalFree(hData);
            continue;
        }

        memcpy(pDest, entry.data.data(), entry.dataSize);
        GlobalUnlock(hData);

        if (SetClipboardData(entry.format, hData) == nullptr)
        {
            GlobalFree(hData);  // On failure, we must free the handle ourselves
        }
        // On success, system owns hData -- do NOT free
    }

    // Write the Windows standard "ignore this clipboard content" markers in the
    // same OpenClipboard session as the restored data. Clipboard-history and
    // cloud-clipboard monitor services skip this snapshot instead of ingesting a
    // transient Ctrl+C copy produced by the selection fallback.
    const IgnoreMarkerFormats &markers = GetIgnoreMarkerFormats();
    if (!BackupContainsFormat(backup, markers.excludeFromMonitor))
        SetIgnoreMarkerData(markers.excludeFromMonitor, 1);
    if (!BackupContainsFormat(backup, markers.canIncludeInHistory))
        SetIgnoreMarkerData(markers.canIncludeInHistory, sizeof(DWORD));
    if (!BackupContainsFormat(backup, markers.canUploadToCloud))
        SetIgnoreMarkerData(markers.canUploadToCloud, sizeof(DWORD));

    CloseClipboard();
    return true;
}