/**
 * @file
 * @brief Pure C ABI implementation: UTF-16 <-> UTF-8 bridging and callbacks.
 */
#define WIN32_LEAN_AND_MEAN 1

#include "qb_selection_ffi.h"

#include <windows.h>

#include <cstdlib>
#include <cstring>
#include <exception>
#include <new>
#include <string>
#include <utility>
#include <vector>

#include "lib/clipboard.h"
#include "lib/string_pool.h"
#include "lib/utils.h"
#include "native_host.h"

namespace
{

char *DuplicateUtf8(const std::string &value)
{
    char *copy = static_cast<char *>(malloc(value.size() + 1));
    if (!copy)
        return nullptr;
    memcpy(copy, value.c_str(), value.size() + 1);
    return copy;
}

void SetError(char **errorMessage, const std::string &message)
{
    if (errorMessage)
        *errorMessage = DuplicateUtf8(message);
}

QbSelectionPoint ToC(const POINT &point)
{
    QbSelectionPoint result;
    result.x = point.x;
    result.y = point.y;
    return result;
}

std::vector<std::string> ToStringList(const QbSelectionStringList &list)
{
    std::vector<std::string> result;
    if (!list.items)
        return result;
    result.reserve(list.count);
    for (uint32_t i = 0; i < list.count; ++i)
    {
        const char *item = list.items[i];
        if (item)
            result.emplace_back(item);
    }
    return result;
}

int32_t ToCEventKind(NativeEventKind kind)
{
    switch (kind)
    {
        case NativeEventKind::Selection:
            return QB_SELECTION_EVENT_SELECTION;
        case NativeEventKind::SelectionMissed:
            return QB_SELECTION_EVENT_SELECTION_MISSED;
        case NativeEventKind::MouseDown:
            return QB_SELECTION_EVENT_MOUSE_DOWN;
        case NativeEventKind::MouseWheel:
            return QB_SELECTION_EVENT_MOUSE_WHEEL;
        case NativeEventKind::KeyDown:
            return QB_SELECTION_EVENT_KEY_DOWN;
        case NativeEventKind::Error:
            return QB_SELECTION_EVENT_ERROR;
        case NativeEventKind::Status:
        default:
            return QB_SELECTION_EVENT_STATUS;
    }
}

NativeEventCallback MakeCallback(QbSelectionEventCallback callback, void *userData)
{
    return [callback, userData](const NativeEvent &event)
    {
        if (!callback)
            return;

        QbSelectionEvent out = {};
        out.kind = ToCEventKind(event.kind);

        std::string text;
        std::string programName;
        std::string reason;
        std::string message;

        switch (event.kind)
        {
            case NativeEventKind::Selection:
            case NativeEventKind::SelectionMissed:
                text = StringPool::WideToUtf8(event.selection.text);
                programName = StringPool::WideToUtf8(event.selection.programName);
                out.text = text.c_str();
                out.program_name = programName.c_str();
                out.start_top = ToC(event.selection.startTop);
                out.start_bottom = ToC(event.selection.startBottom);
                out.end_top = ToC(event.selection.endTop);
                out.end_bottom = ToC(event.selection.endBottom);
                out.mouse_pos_start = ToC(event.selection.mousePosStart);
                out.mouse_pos_end = ToC(event.selection.mousePosEnd);
                out.method = static_cast<int32_t>(event.selection.method);
                out.pos_level = static_cast<int32_t>(event.selection.posLevel);
                reason = event.reason;
                out.reason = reason.c_str();
                break;

            case NativeEventKind::MouseDown:
                out.x = event.x;
                out.y = event.y;
                break;

            case NativeEventKind::KeyDown:
                out.vk_code = static_cast<int32_t>(event.vkCode);
                out.sys = event.sys ? 1 : 0;
                break;

            case NativeEventKind::MouseWheel:
                break;

            case NativeEventKind::Status:
            case NativeEventKind::Error:
                message = event.message;
                out.message = message.c_str();
                break;
        }

        callback(&out, userData);
    };
}
}  // namespace

struct QbSelectionEngine
{
    NativeHost host;
};

extern "C"
{
    QbSelectionEngine *qb_sel_engine_create(void)
    {
        try
        {
            return new (std::nothrow) QbSelectionEngine();
        }
        catch (...)
        {
            return nullptr;
        }
    }

    void qb_sel_engine_destroy(QbSelectionEngine *engine)
    {
        if (!engine)
            return;
        try
        {
            engine->host.Stop();
        }
        catch (...)
        {
            // Destruction must never propagate a C++ exception into Rust.
        }
        delete engine;
    }

    int32_t qb_sel_engine_start(QbSelectionEngine *engine, const QbSelectionConfig *config,
                                QbSelectionEventCallback callback, void *user_data, char **error_message)
    {
        if (error_message)
            *error_message = nullptr;
        if (!engine)
        {
            SetError(error_message, "Selection engine handle is null");
            return 0;
        }
        if (!callback)
        {
            SetError(error_message, "Selection event callback is null");
            return 0;
        }

        // No C++ exception may cross the C ABI boundary.
        try
        {
            NativeSelectionOptions options;
            if (config)
            {
                options.passiveMode = config->passive_mode != 0;
                options.enableClipboard = config->enable_clipboard != 0;
                options.debug = config->debug != 0;
                options.globalExcludeList = ToStringList(config->global_exclude_list);
                options.excludeClipboardCursorDetect = ToStringList(config->exclude_clipboard_cursor_detect);
                options.includeClipboardDelayRead = ToStringList(config->include_clipboard_delay_read);
            }

            std::string error;
            if (!engine->host.Start(options, MakeCallback(callback, user_data), error))
            {
                SetError(error_message, error);
                return 0;
            }
            return 1;
        }
        catch (const std::exception &exception)
        {
            try
            {
                engine->host.Stop();
            }
            catch (...)
            {
            }
            SetError(error_message, exception.what());
            return 0;
        }
        catch (...)
        {
            try
            {
                engine->host.Stop();
            }
            catch (...)
            {
            }
            SetError(error_message, "Unexpected native exception while starting the selection engine");
            return 0;
        }
    }

    void qb_sel_engine_stop(QbSelectionEngine *engine)
    {
        if (engine)
            engine->host.Stop();
    }

    int32_t qb_sel_engine_get_current_selection(QbSelectionEngine *engine, QbSelectionInfo *out_info,
                                                char **error_message)
    {
        if (error_message)
            *error_message = nullptr;
        if (!engine)
        {
            SetError(error_message, "Selection engine handle is null");
            return -1;
        }
        if (!out_info)
        {
            SetError(error_message, "Selection info output is null");
            return -1;
        }
        memset(out_info, 0, sizeof(*out_info));

        try
        {
            TextSelectionInfo info;
            std::string error;
            if (!engine->host.GetCurrentSelection(info, error))
            {
                if (!error.empty())
                {
                    SetError(error_message, error);
                    return -1;
                }
                return 0;
            }

            char *text = DuplicateUtf8(StringPool::WideToUtf8(info.text));
            char *programName = DuplicateUtf8(StringPool::WideToUtf8(info.programName));
            if (!text || !programName)
            {
                free(text);
                free(programName);
                SetError(error_message, "Failed to allocate selection strings");
                return -1;
            }

            out_info->text = text;
            out_info->program_name = programName;
            out_info->start_top = ToC(info.startTop);
            out_info->start_bottom = ToC(info.startBottom);
            out_info->end_top = ToC(info.endTop);
            out_info->end_bottom = ToC(info.endBottom);
            out_info->mouse_pos_start = ToC(info.mousePosStart);
            out_info->mouse_pos_end = ToC(info.mousePosEnd);
            out_info->method = static_cast<int32_t>(info.method);
            out_info->pos_level = static_cast<int32_t>(info.posLevel);
            return 1;
        }
        catch (const std::exception &exception)
        {
            SetError(error_message, exception.what());
            return -1;
        }
        catch (...)
        {
            SetError(error_message, "Unexpected native exception during the selection query");
            return -1;
        }
    }

    int32_t qb_sel_engine_reinstall_hooks(QbSelectionEngine *engine, char **error_message)
    {
        if (error_message)
            *error_message = nullptr;
        if (!engine)
        {
            SetError(error_message, "Selection engine handle is null");
            return 0;
        }
        try
        {
            std::string error;
            if (!engine->host.ReinstallHooks(error))
            {
                SetError(error_message, error);
                return 0;
            }
            return 1;
        }
        catch (const std::exception &exception)
        {
            SetError(error_message, exception.what());
            return 0;
        }
        catch (...)
        {
            SetError(error_message, "Unexpected native exception during hook reinstallation");
            return 0;
        }
    }

    void qb_sel_string_free(char *value)
    {
        free(value);
    }

    int32_t qb_sel_current_cursor_pos(int32_t *x, int32_t *y)
    {
        if (!x || !y)
            return 0;
        try
        {
            POINT cursor = {0, 0};
            if (!GetCursorPosition(cursor))
                return 0;
            *x = cursor.x;
            *y = cursor.y;
            return 1;
        }
        catch (...)
        {
            return 0;
        }
    }

    void qb_sel_selection_info_clear(QbSelectionInfo *info)
    {
        if (!info)
            return;
        free(info->text);
        free(info->program_name);
        memset(info, 0, sizeof(*info));
    }

    int32_t qb_sel_test_peek_event_roundtrip(void)
    {
        bool signaledWhileActive = false;
        {
            ClipboardPeekGuard guard;
            if (!guard.IsActive())
                return 0;
            HANDLE probe = OpenEventW(SYNCHRONIZE, FALSE, kClipboardPeekEventName);
            if (probe)
            {
                signaledWhileActive = WaitForSingleObject(probe, 0) == WAIT_OBJECT_0;
                CloseHandle(probe);
            }
        }
        if (!signaledWhileActive)
            return 0;

        // After the guard leaves scope the event must be reset. If no other
        // process holds the named event, the object is gone entirely, which is
        // also a successful reset.
        HANDLE probe = OpenEventW(SYNCHRONIZE, FALSE, kClipboardPeekEventName);
        if (!probe)
            return 1;
        const bool reset = WaitForSingleObject(probe, 0) == WAIT_TIMEOUT;
        CloseHandle(probe);
        return reset ? 1 : 0;
    }
}
