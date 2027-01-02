import io
from ms_cfb.Models.DataStreams.array_stream import ArrayStream
from ms_cfb.Models.DataStreams.file_stream import FileStream
from typing import TypeVar


T = TypeVar('T', bound='FileArray')


class FileArray(ArrayStream):
    """
    A FileArray is an array of FileStream objects.
    """

    def _render_element(self: T, dir: 'FileStream') -> bytes:
        buffer = io.BytesIO()
        dir.to_file(buffer)
        return buffer.getvalue()
