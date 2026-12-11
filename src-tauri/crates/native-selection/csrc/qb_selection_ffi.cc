/**
 * @file
 * @brief Pure C ABI implementation: UTF-16 <-> UTF-8 bridging and callbacks.
 */
#define WIN32_LEAN_AND_MEAN 1

#include "qb_selection_ffi.h"

#include <windows.h>

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <new>
#include <string>
#include <utility>
#include <vector>

#include "core/engine.h"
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

//---------------------------------------------------------------------------
// Test-only invasive helpers
//---------------------------------------------------------------------------

constexpr wchar_t kInvisibleTestWindowClassName[] = L"QuickBarInvisibleSelectionTestHost";
constexpr wchar_t kInvisibleTestOldEditProcProperty[] = L"QuickBarInvisibleTestOldEditProc";

/**
 * Minimal real MSAA provider for the synthetic EDIT control.
 *
 * The stock EDIT accessibility object reports selection as a child index, not
 * text, so tests install this provider through WM_GETOBJECT. The production
 * SelectionEngine then consumes it through the same AccessibleObjectFromWindow
 * -> IAccessible::get_accSelection path used for real applications.
 */
class InvisibleEditAccessible final : public IAccessible
{
  public:
    explicit InvisibleEditAccessible(HWND edit) : edit_(edit) {}

    InvisibleEditAccessible(const InvisibleEditAccessible &) = delete;
    InvisibleEditAccessible &operator=(const InvisibleEditAccessible &) = delete;

    // IUnknown
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void **result) override
    {
        if (!result)
            return E_POINTER;
        *result = nullptr;
        if (riid == IID_IUnknown || riid == IID_IDispatch || riid == IID_IAccessible)
        {
            *result = static_cast<IAccessible *>(this);
            AddRef();
            return S_OK;
        }
        return E_NOINTERFACE;
    }

    ULONG STDMETHODCALLTYPE AddRef() override
    {
        return static_cast<ULONG>(InterlockedIncrement(&referenceCount_));
    }

    ULONG STDMETHODCALLTYPE Release() override
    {
        const LONG remaining = InterlockedDecrement(&referenceCount_);
        if (remaining == 0)
            delete this;
        return static_cast<ULONG>(remaining);
    }

    // IDispatch
    HRESULT STDMETHODCALLTYPE GetTypeInfoCount(UINT *count) override
    {
        if (!count)
            return E_INVALIDARG;
        *count = 0;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE GetTypeInfo(UINT, LCID, ITypeInfo **) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE GetIDsOfNames(REFIID, LPOLESTR *, UINT, LCID, DISPID *) override
    {
        return E_NOTIMPL;
    }

    HRESULT STDMETHODCALLTYPE Invoke(DISPID, REFIID, LCID, WORD, DISPPARAMS *, VARIANT *, EXCEPINFO *,
                                     UINT *) override
    {
        return E_NOTIMPL;
    }

    // IAccessible
    HRESULT STDMETHODCALLTYPE get_accParent(IDispatch **) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE get_accChildCount(long *count) override
    {
        if (!count)
            return E_INVALIDARG;
        *count = 0;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE get_accChild(VARIANT, IDispatch **) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE get_accName(VARIANT, BSTR *name) override
    {
        return WriteEmptyBstr(name);
    }

    HRESULT STDMETHODCALLTYPE get_accValue(VARIANT, BSTR *value) override
    {
        return WriteEmptyBstr(value);
    }

    HRESULT STDMETHODCALLTYPE get_accDescription(VARIANT, BSTR *) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE get_accRole(VARIANT, VARIANT *role) override
    {
        if (!role)
            return E_INVALIDARG;
        VariantInit(role);
        role->vt = VT_I4;
        role->lVal = ROLE_SYSTEM_TEXT;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE get_accState(VARIANT, VARIANT *state) override
    {
        if (!state)
            return E_INVALIDARG;
        VariantInit(state);
        state->vt = VT_I4;
        state->lVal = STATE_SYSTEM_FOCUSABLE;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE get_accHelp(VARIANT, BSTR *) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE get_accHelpTopic(BSTR *, VARIANT, long *) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE get_accKeyboardShortcut(VARIANT, BSTR *) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE get_accFocus(VARIANT *focus) override
    {
        if (!focus)
            return E_INVALIDARG;
        VariantInit(focus);
        return S_FALSE;
    }

    /** The production retrieval path consumes this exact BSTR selection. */
    HRESULT STDMETHODCALLTYPE get_accSelection(VARIANT *selection) override
    {
        if (!selection)
            return E_INVALIDARG;
        VariantInit(selection);
        const std::wstring text = ReadSelectedText();
        if (text.empty())
            return S_FALSE;
        BSTR value = SysAllocStringLen(text.data(), static_cast<UINT>(text.size()));
        if (!value)
            return E_OUTOFMEMORY;
        selection->vt = VT_BSTR;
        selection->bstrVal = value;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE get_accDefaultAction(VARIANT, BSTR *) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE accSelect(long, VARIANT) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE accLocation(long *left, long *top, long *width, long *height, VARIANT) override
    {
        if (left)
            *left = 0;
        if (top)
            *top = 0;
        if (width)
            *width = 0;
        if (height)
            *height = 0;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE accNavigate(long, VARIANT, VARIANT *) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE accHitTest(long, long, VARIANT *) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE accDoDefaultAction(VARIANT) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE put_accName(VARIANT, BSTR) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE put_accValue(VARIANT, BSTR) override { return E_NOTIMPL; }

  private:
    ~InvisibleEditAccessible() = default;

    static HRESULT WriteEmptyBstr(BSTR *value)
    {
        if (!value)
            return E_INVALIDARG;
        *value = SysAllocString(L"");
        return *value ? S_OK : E_OUTOFMEMORY;
    }

    std::wstring ReadSelectedText() const
    {
        if (!edit_ || !IsWindow(edit_))
            return {};
        DWORD start = 0;
        DWORD end = 0;
        SendMessageW(edit_, EM_GETSEL, reinterpret_cast<WPARAM>(&start), reinterpret_cast<LPARAM>(&end));
        if (end <= start)
            return {};

        const int length = static_cast<int>(SendMessageW(edit_, WM_GETTEXTLENGTH, 0, 0));
        if (length <= 0)
            return {};
        std::wstring whole(static_cast<size_t>(length) + 1, L'\0');
        const int copied = static_cast<int>(
            SendMessageW(edit_, WM_GETTEXT, static_cast<WPARAM>(whole.size()), reinterpret_cast<LPARAM>(whole.data())));
        if (copied <= 0)
            return {};
        whole.resize(static_cast<size_t>(copied));

        const size_t begin = static_cast<size_t>(start);
        const size_t finish = std::min(static_cast<size_t>(end), whole.size());
        if (begin >= whole.size() || finish <= begin)
            return {};
        return whole.substr(begin, finish - begin);
    }

    LONG referenceCount_ = 1;
    HWND edit_ = nullptr;
};

LRESULT CALLBACK InvisibleEditWindowProc(HWND hwnd, UINT message, WPARAM wParam, LPARAM lParam)
{
    if (message == WM_GETOBJECT && static_cast<LONG>(lParam) == OBJID_CLIENT)
    {
        auto *accessible = new (std::nothrow) InvisibleEditAccessible(hwnd);
        if (accessible)
        {
            const LRESULT result = LresultFromObject(IID_IAccessible, wParam, accessible);
            accessible->Release();
            if (result)
                return result;
        }
    }
    if (message == WM_NCDESTROY)
    {
        // Take the original procedure and drop the property before forwarding
        // so no subclass state survives the window's destruction.
        const WNDPROC previous =
            reinterpret_cast<WNDPROC>(RemovePropW(hwnd, kInvisibleTestOldEditProcProperty));
        if (previous)
            return CallWindowProcW(previous, hwnd, message, wParam, lParam);
        return DefWindowProcW(hwnd, message, wParam, lParam);
    }
    const WNDPROC previous = reinterpret_cast<WNDPROC>(GetPropW(hwnd, kInvisibleTestOldEditProcProperty));
    if (previous)
        return CallWindowProcW(previous, hwnd, message, wParam, lParam);
    return DefWindowProcW(hwnd, message, wParam, lParam);
}

/**
 * Create an off-screen, fully transparent top-level window with a child EDIT
 * control. The window is never shown and is placed far outside every monitor,
 * so automated selection tests cannot flash or steal focus.
 */
HWND CreateInvisibleEditWindow()
{
    HINSTANCE instance = GetModuleHandleW(nullptr);
    WNDCLASSEXW windowClass = {};
    windowClass.cbSize = sizeof(windowClass);
    windowClass.lpfnWndProc = DefWindowProcW;
    windowClass.hInstance = instance;
    windowClass.lpszClassName = kInvisibleTestWindowClassName;
    if (!RegisterClassExW(&windowClass) && GetLastError() != ERROR_CLASS_ALREADY_EXISTS)
    {
        fprintf(stderr, "[native-selection-test] RegisterClassExW failed: %lu\n", GetLastError());
        return nullptr;
    }

    HWND host = CreateWindowExW(WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                                kInvisibleTestWindowClassName, L"QuickBar Invisible Selection Test", WS_POPUP,
                                -20000, -20000, 640, 200, nullptr, nullptr, instance, nullptr);
    if (!host)
    {
        fprintf(stderr, "[native-selection-test] CreateWindowExW(host) failed: %lu\n", GetLastError());
        return nullptr;
    }
    // Zero alpha before any layout/display; the host is never shown.
    SetLayeredWindowAttributes(host, 0, 0, LWA_ALPHA);

    HWND edit = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, L"EDIT", L"",
                                WS_CHILD | WS_VISIBLE | ES_MULTILINE | ES_LEFT | ES_AUTOVSCROLL, 0, 0, 600, 150,
                                host, nullptr, instance, nullptr);
    if (!edit)
    {
        fprintf(stderr, "[native-selection-test] CreateWindowExW(edit) failed: %lu\n", GetLastError());
        DestroyWindow(host);
        return nullptr;
    }
    // Child windows reject WS_EX_LAYERED at creation time on current Windows;
    // add it afterwards and make the control fully transparent as well.
    const LONG_PTR editExStyle = GetWindowLongPtrW(edit, GWL_EXSTYLE);
    if (editExStyle != 0)
        SetWindowLongPtrW(edit, GWL_EXSTYLE, editExStyle | WS_EX_LAYERED);
    SetLayeredWindowAttributes(edit, 0, 0, LWA_ALPHA);

    // Expose the EDIT selection through the real MSAA entry point without
    // ever showing or focusing the control.
    const WNDPROC previous =
        reinterpret_cast<WNDPROC>(SetWindowLongPtrW(edit, GWLP_WNDPROC,
                                                    reinterpret_cast<LONG_PTR>(InvisibleEditWindowProc)));
    SetPropW(edit, kInvisibleTestOldEditProcProperty, reinterpret_cast<HANDLE>(previous));
    return edit;
}

/**
 * Run the production retrieval pipeline for one exact HWND with the clipboard
 * fallback disabled, inside a temporary MTA COM apartment on the caller thread.
 */
int32_t ReadWindowSelection(HWND hwnd, QbSelectionInfo *out_info, char **error_message)
{
    memset(out_info, 0, sizeof(*out_info));
    if (!hwnd || !IsWindow(hwnd))
    {
        SetError(error_message, "Test selection read requires a valid window handle");
        return -1;
    }

    const HRESULT comResult = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool comInitialized = SUCCEEDED(comResult);
    if (!comInitialized && comResult != RPC_E_CHANGED_MODE)
    {
        SetError(error_message, "Failed to initialize MTA COM for the test selection read");
        return -1;
    }

    IUIAutomation *automation = nullptr;
    const HRESULT createResult =
        CoCreateInstance(__uuidof(CUIAutomation), nullptr, CLSCTX_INPROC_SERVER, __uuidof(IUIAutomation),
                         reinterpret_cast<void **>(&automation));
    if (FAILED(createResult) || !automation)
    {
        if (comInitialized)
            CoUninitialize();
        SetError(error_message, "Failed to create the UIA client for the test selection read");
        return -1;
    }

    int32_t result = -1;
    try
    {
        SelectionEngine engine(automation);
        SelectionConfigSnapshot config;
        // Never touch the user's real clipboard from an automated test.
        config.clipboardEnabled = false;
        config.triggeredByUser = true;
        config.globalFilterMode = FilterMode::Default;

        TextSelectionInfo info;
        const bool found = engine.GetSelectedText(hwnd, info, config, ClipboardLockMode::TryOnly, nullptr);
        if (found)
        {
            char *text = DuplicateUtf8(StringPool::WideToUtf8(info.text));
            char *programName = DuplicateUtf8(StringPool::WideToUtf8(info.programName));
            if (!text || !programName)
            {
                free(text);
                free(programName);
                SetError(error_message, "Failed to allocate selection strings");
            }
            else
            {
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
                result = 1;
            }
        }
        else
        {
            result = 0;
        }
    }
    catch (const std::exception &exception)
    {
        SetError(error_message, exception.what());
        result = -1;
    }
    catch (...)
    {
        SetError(error_message, "Unexpected native exception during the test selection read");
        result = -1;
    }

    automation->Release();
    if (comInitialized)
        CoUninitialize();
    return result;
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

    const uint16_t *qb_sel_test_clipboard_peek_event_name(void)
    {
        return reinterpret_cast<const uint16_t *>(kClipboardPeekEventName);
    }

    const uint16_t *qb_sel_test_self_toolbar_class_name(void)
    {
        return reinterpret_cast<const uint16_t *>(kQuickBarToolbarWindowClassName);
    }

    int32_t qb_sel_test_is_self_toolbar_class(const uint16_t *class_name)
    {
        return IsQuickBarToolbarWindowClass(reinterpret_cast<const wchar_t *>(class_name)) ? 1 : 0;
    }

    intptr_t qb_sel_test_engine_hook_window(QbSelectionEngine *engine)
    {
        if (!engine)
            return 0;
        return reinterpret_cast<intptr_t>(engine->host.GetHookWindowForTest());
    }

    int32_t qb_sel_test_engine_post_hook_message(QbSelectionEngine *engine, uint32_t message, uintptr_t wparam,
                                                 intptr_t lparam)
    {
        if (!engine)
            return 0;
        return engine->host.PostHookWindowMessageForTest(static_cast<UINT>(message), static_cast<WPARAM>(wparam),
                                                         static_cast<LPARAM>(lparam))
                   ? 1
                   : 0;
    }

    intptr_t qb_sel_test_create_invisible_edit_window(void)
    {
        try
        {
            return reinterpret_cast<intptr_t>(CreateInvisibleEditWindow());
        }
        catch (...)
        {
            return 0;
        }
    }

    int32_t qb_sel_test_destroy_invisible_edit_window(intptr_t edit_hwnd)
    {
        HWND edit = reinterpret_cast<HWND>(edit_hwnd);
        if (!edit || !IsWindow(edit))
            return 0;
        HWND host = GetAncestor(edit, GA_ROOT);
        return DestroyWindow(host ? host : edit) ? 1 : 0;
    }

    int32_t qb_sel_test_set_edit_text(intptr_t edit_hwnd, const uint16_t *text)
    {
        HWND edit = reinterpret_cast<HWND>(edit_hwnd);
        if (!edit || !IsWindow(edit) || !text)
            return 0;
        return SetWindowTextW(edit, reinterpret_cast<const wchar_t *>(text)) ? 1 : 0;
    }

    int32_t qb_sel_test_set_edit_selection(intptr_t edit_hwnd, uint32_t start, uint32_t end)
    {
        HWND edit = reinterpret_cast<HWND>(edit_hwnd);
        if (!edit || !IsWindow(edit) || end < start)
            return 0;
        SendMessageW(edit, EM_SETSEL, static_cast<WPARAM>(start), static_cast<LPARAM>(end));
        return 1;
    }

    int32_t qb_sel_test_read_window_selection(intptr_t hwnd, QbSelectionInfo *out_info, char **error_message)
    {
        if (error_message)
            *error_message = nullptr;
        if (!out_info)
        {
            SetError(error_message, "Selection info output is null");
            return -1;
        }
        try
        {
            return ReadWindowSelection(reinterpret_cast<HWND>(hwnd), out_info, error_message);
        }
        catch (const std::exception &exception)
        {
            SetError(error_message, exception.what());
            return -1;
        }
        catch (...)
        {
            SetError(error_message, "Unexpected native exception during the test selection read");
            return -1;
        }
    }
}
