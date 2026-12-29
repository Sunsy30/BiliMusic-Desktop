package app.bilimusic.player

import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract

// Some system pickers return a single tree in ClipData instead of Intent.data.
internal fun Intent.selectedDirectoryUri(): Uri {
    val uri = requireNotNull(data ?: clipData?.takeIf { it.itemCount == 1 }?.getItemAt(0)?.uri)
    require(uri.scheme == ContentResolver.SCHEME_CONTENT && DocumentsContract.isTreeUri(uri))
    return uri
}
