package io.github.apptochite;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.util.JsonReader;
import android.util.JsonToken;
import android.util.MalformedJsonException;

import androidx.activity.result.ActivityResult;
import androidx.documentfile.provider.DocumentFile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * Папочный бэкап для APK через Storage Access Framework (SAF).
 *
 * На Android 11+ прямая запись в публичные Документы запрещена scoped storage
 * (см. историю: @capacitor/filesystem Directory.Documents падал с «нет доступа
 * к памяти»). SAF — единственный способ писать в видимую пользователю,
 * переживающую удаление приложения папку: юзер сам выбирает её через системный
 * пикер (ACTION_OPEN_DOCUMENT_TREE), а мы забираем persistable-доступ к tree Uri.
 *
 * Плагин локальный — регистрируется в MainActivity.registerPlugin().
 * Файлы пишутся в корень выбранной папки (без подкаталога): юзер выбрал её явно.
 */
@CapacitorPlugin(name = "SafFolder")
public class SafFolderPlugin extends Plugin {

    private static final String MIME_JSON = "application/json";

    // ── Выбор папки (системный пикер) ─────────────────────────────────────────

    @PluginMethod
    public void pickFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
        );
        startActivityForResult(call, intent, "pickFolderResult");
    }

    // ВАЖНО: call может быть null. Пока открыт системный пикер, агрессивные
    // прошивки (Samsung, MIUI, EMUI) выгружают приложение; Activity и WebView
    // пересоздаются, JS-промис pickFolder исчезает — результат некому принять.
    // Поэтому разрешение и выбранную папку фиксируем ВСЕГДА, независимо от call:
    // JS заберёт её на старте через getPendingFolder и довыполнит включение.
    @ActivityCallback
    private void pickFolderResult(PluginCall call, ActivityResult result) {
        Uri treeUri = (result.getResultCode() == Activity.RESULT_OK && result.getData() != null)
            ? result.getData().getData()
            : null;
        if (treeUri == null) {
            if (call != null) call.reject("cancelled", "CANCELLED");
            return;
        }
        try {
            final int flags = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
            getContext().getContentResolver().takePersistableUriPermission(treeUri, flags);
        } catch (Exception e) {
            if (call != null) call.reject("Failed to persist folder access: " + e.getMessage());
            return;
        }
        DocumentFile dir = DocumentFile.fromTreeUri(getContext(), treeUri);
        String name = dir != null && dir.getName() != null ? dir.getName() : "";
        savePendingFolder(treeUri.toString(), name);
        if (call != null) {
            JSObject ret = new JSObject();
            ret.put("uri", treeUri.toString());
            ret.put("name", name);
            call.resolve(ret);
        }
    }

    // ── Незавершённый выбор папки (переживает смерть процесса) ───────────────

    private static final String PREFS = "SafFolderPlugin";
    private static final String PREF_PENDING_URI = "pendingUri";
    private static final String PREF_PENDING_NAME = "pendingName";

    private void savePendingFolder(String uri, String name) {
        // commit(), не apply(): процесс могли убить сразу после возврата из пикера —
        // синхронная запись гарантирует, что выбор доедет до диска.
        getContext().getSharedPreferences(PREFS, Activity.MODE_PRIVATE)
            .edit()
            .putString(PREF_PENDING_URI, uri)
            .putString(PREF_PENDING_NAME, name)
            .commit();
    }

    /** Последняя выбранная в пикере папка, ещё не подтверждённая JS-стороной. Пустой объект, если нет. */
    @PluginMethod
    public void getPendingFolder(PluginCall call) {
        SharedPreferences sp = getContext().getSharedPreferences(PREFS, Activity.MODE_PRIVATE);
        String uri = sp.getString(PREF_PENDING_URI, null);
        JSObject ret = new JSObject();
        if (uri != null) {
            ret.put("uri", uri);
            ret.put("name", sp.getString(PREF_PENDING_NAME, ""));
        }
        call.resolve(ret);
    }

    /** JS подтвердил (или отменил) подключение папки — маркер больше не нужен. */
    @PluginMethod
    public void clearPendingFolder(PluginCall call) {
        getContext().getSharedPreferences(PREFS, Activity.MODE_PRIVATE)
            .edit()
            .remove(PREF_PENDING_URI)
            .remove(PREF_PENDING_NAME)
            .commit();
        call.resolve();
    }

    // ── Запись / чтение / метаданные ──────────────────────────────────────────

    private static final String BACKUP = "apptochite-auto.json";
    private static final String PREVIOUS_BACKUP = "apptochite-auto-prev.json";

    private File backupCacheFile(String name) throws IOException {
        if (name == null || !name.matches("saf-backup-[a-z0-9-]{8,64}\\.json")) {
            throw new IOException("Invalid backup cache filename");
        }
        return new File(getContext().getCacheDir(), name);
    }

    private InputStream openInput(DocumentFile file) throws IOException {
        InputStream input = getContext().getContentResolver().openInputStream(file.getUri());
        if (input == null) throw new IOException("Could not open input stream");
        return input;
    }

    private static void copy(InputStream input, OutputStream output) throws IOException {
        byte[] chunk = new byte[64 * 1024];
        int read;
        while ((read = input.read(chunk)) != -1) output.write(chunk, 0, read);
    }

    @PluginMethod
    public void saveStonesCsv(PluginCall call) {
        String cacheName = call.getString("cacheName");
        if (cacheName == null || !cacheName.matches("saf-stones-[a-z0-9-]{8,64}\\.csv")
            || !new File(getContext().getCacheDir(), cacheName).isFile()) {
            call.reject("Missing CSV cache file");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("text/csv");
        intent.putExtra(Intent.EXTRA_TITLE, "stones.csv");
        try {
            startActivityForResult(call, intent, "saveStonesCsvResult");
        } catch (Exception e) {
            call.reject("Could not open the save dialog", e);
        }
    }

    @ActivityCallback
    private void saveStonesCsvResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        String cacheName = call.getString("cacheName");
        if (cacheName == null || !cacheName.matches("saf-stones-[a-z0-9-]{8,64}\\.csv")) {
            call.reject("Missing CSV cache file");
            return;
        }
        File source = new File(getContext().getCacheDir(), cacheName);
        Uri destination = result.getResultCode() == Activity.RESULT_OK && result.getData() != null
            ? result.getData().getData()
            : null;
        getBridge().execute(() -> {
            try {
                if (destination != null) {
                    try (InputStream input = new FileInputStream(source);
                         OutputStream output = getContext().getContentResolver().openOutputStream(destination, "wt")) {
                        if (output == null) throw new IOException("Could not open output stream");
                        copy(input, output);
                    }
                }
                JSObject response = new JSObject();
                response.put("saved", destination != null);
                call.resolve(response);
            } catch (Exception e) {
                if (destination != null) {
                    try {
                        DocumentsContract.deleteDocument(getContext().getContentResolver(), destination);
                    } catch (Exception ignored) {
                        // Some providers do not allow deleting the incomplete document.
                    }
                }
                call.reject("Could not save CSV", e);
            } finally {
                source.delete();
            }
        });
    }

    private boolean isCompleteBackup(DocumentFile file) throws IOException {
        try (JsonReader reader = new JsonReader(new InputStreamReader(openInput(file), StandardCharsets.UTF_8))) {
            boolean hasVersion = false;
            boolean hasExportedAt = false;
            boolean hasData = false;
            reader.beginObject();
            while (reader.hasNext()) {
                switch (reader.nextName()) {
                    case "version":
                        int version = reader.nextInt();
                        hasVersion = version == 1 || version == 2;
                        break;
                    case "exportedAt":
                        hasExportedAt = reader.peek() == JsonToken.STRING;
                        reader.skipValue();
                        break;
                    case "data":
                        hasData = reader.peek() == JsonToken.BEGIN_OBJECT;
                        reader.skipValue();
                        break;
                    default:
                        reader.skipValue();
                }
            }
            reader.endObject();
            return hasVersion && hasExportedAt && hasData && reader.peek() == JsonToken.END_DOCUMENT;
        } catch (EOFException | MalformedJsonException | IllegalStateException | NumberFormatException e) {
            return false;
        }
    }

    private void writeBackup(DocumentFile dir, String name, InputStream input) throws IOException {
        DocumentFile file = dir.findFile(name);
        if (file == null) file = dir.createFile(MIME_JSON, name);
        if (file == null || !name.equals(file.getName())) throw new IOException("Could not create " + name);
        try (OutputStream output = getContext().getContentResolver().openOutputStream(file.getUri(), "wt")) {
            if (output == null) throw new IOException("Could not open output stream");
            copy(input, output);
        }
        mediaScan(file.getUri());
    }

    @PluginMethod
    public synchronized void publishBackup(PluginCall call) {
        String treeUri = call.getString("treeUri");
        DocumentFile dir = treeUri == null ? null : openDir(treeUri);
        if (dir == null || !dir.canWrite()) {
            call.reject("no-permission", "NO_PERMISSION");
            return;
        }
        try {
            File source = backupCacheFile(call.getString("cacheName"));
            if (!source.isFile() || source.length() == 0) throw new IOException("Empty backup cache file");
            DocumentFile current = dir.findFile(BACKUP);
            // Сбой записи предыдущей копии оставляет текущий файл в покое.
            // Усечённый текущий файл после прерывания не заменяет исправный предыдущий.
            if (current != null && isCompleteBackup(current)) {
                try (InputStream input = openInput(current)) {
                    writeBackup(dir, PREVIOUS_BACKUP, input);
                }
            }
            try (InputStream input = new FileInputStream(source)) {
                writeBackup(dir, BACKUP, input);
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("write-failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public synchronized void stageBackupForRead(PluginCall call) {
        String treeUri = call.getString("treeUri");
        String name = call.getString("name");
        if (treeUri == null || (!BACKUP.equals(name) && !PREVIOUS_BACKUP.equals(name))) {
            call.reject("treeUri and a backup filename are required");
            return;
        }
        DocumentFile dir = openDir(treeUri);
        if (dir == null) {
            call.reject("no-permission", "NO_PERMISSION");
            return;
        }
        DocumentFile file = dir.findFile(name);
        if (file == null || !file.exists()) {
            call.reject("not-found", "NOT_FOUND");
            return;
        }
        try {
            File cache = backupCacheFile(call.getString("cacheName"));
            try (InputStream input = openInput(file); OutputStream output = new FileOutputStream(cache)) {
                copy(input, output);
            }
            JSObject ret = new JSObject();
            ret.put("uri", Uri.fromFile(cache).toString());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("read-failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stat(PluginCall call) {
        String treeUri = call.getString("treeUri");
        String name = call.getString("name");
        if (treeUri == null || name == null) {
            call.reject("treeUri and name are required");
            return;
        }
        DocumentFile dir = openDir(treeUri);
        if (dir == null) {
            call.reject("no-permission", "NO_PERMISSION");
            return;
        }
        DocumentFile file = dir.findFile(name);
        if (file == null || !file.exists()) {
            call.reject("not-found", "NOT_FOUND");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("size", file.length());
        ret.put("mtime", file.lastModified());
        call.resolve(ret);
    }

    /** Проверяет, что persistable-доступ к папке ещё держится и доступен на запись. */
    @PluginMethod
    public void checkAccess(PluginCall call) {
        String treeUri = call.getString("treeUri");
        JSObject ret = new JSObject();
        if (treeUri == null) {
            ret.put("granted", false);
            call.resolve(ret);
            return;
        }
        boolean held = false;
        try {
            List<UriPermission> perms = getContext().getContentResolver().getPersistedUriPermissions();
            for (UriPermission p : perms) {
                if (p.getUri().toString().equals(treeUri) && p.isWritePermission()) {
                    held = true;
                    break;
                }
            }
        } catch (Exception ignored) { /* нет доступа — held остаётся false */ }
        if (held) {
            DocumentFile dir = openDir(treeUri);
            held = dir != null && dir.canWrite();
        }
        ret.put("granted", held);
        call.resolve(ret);
    }

    private DocumentFile openDir(String treeUri) {
        try {
            return DocumentFile.fromTreeUri(getContext(), Uri.parse(treeUri));
        } catch (Exception e) {
            return null;
        }
    }

    /** Регистрирует SAF-файл в MediaStore, чтобы он сразу появился в файловых менеджерах. */
    private void mediaScan(Uri fileUri) {
        try {
            String path = filePathFromDocumentUri(fileUri);
            if (path != null) {
                MediaScannerConnection.scanFile(getContext(), new String[]{ path }, null, null);
            }
        } catch (Exception ignored) { /* best-effort: провайдер без реального пути (Downloads/облако) */ }
    }

    /**
     * Восстанавливает реальный путь файловой системы из document Uri.
     * Работает для ExternalStorageProvider (внутренняя память / SD) и raw-путей;
     * для остальных провайдеров (Downloads, облако) пути нет → null (скан пропускаем).
     */
    private String filePathFromDocumentUri(Uri uri) {
        final String docId = DocumentsContract.getDocumentId(uri);
        if (docId.startsWith("raw:")) return docId.substring(4);
        final String[] split = docId.split(":", 2);
        if (split.length < 2) return null;
        final String volume = split[0];
        final String relative = split[1];
        if ("primary".equalsIgnoreCase(volume)) {
            return Environment.getExternalStorageDirectory() + "/" + relative;
        }
        // Вторичный том (SD-карта) — путь по конвенции /storage/<volume>/...
        return "/storage/" + volume + "/" + relative;
    }
}
