/**
 * File-picker bridge for Melotune-style playlist imports (CSV/M3U/TXT/JSON).
 * Keeps Expo native module calls out of the UI and the pure parser.
 */
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system/legacy";

export interface PickedPlaylistFile {
  name: string;
  uri: string;
  text: string;
}

export function playlistTitleFromFileName(name: string): string {
  const cleaned = String(name || "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.[a-z0-9]{1,5}$/i, "")
    .replace(/[+_]+/g, " ")
    .trim();
  return cleaned || "Imported Playlist";
}

/** Opens the system file picker and returns UTF-8 contents, or null if cancelled. */
export async function pickPlaylistFile(): Promise<PickedPlaylistFile | null> {
  const result = await DocumentPicker.getDocumentAsync({
    type: [
      "text/csv",
      "text/plain",
      "application/json",
      "audio/x-mpegurl",
      "audio/mpegurl",
      "application/vnd.apple.mpegurl",
      "*/*",
    ],
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (result.canceled || !result.assets || result.assets.length === 0) {
    return null;
  }
  const asset = result.assets[0];
  const text = await FileSystem.readAsStringAsync(asset.uri, {
    encoding: FileSystem.EncodingType.UTF8,
  });
  return {
    name: asset.name || "Imported Playlist",
    uri: asset.uri,
    text,
  };
}
