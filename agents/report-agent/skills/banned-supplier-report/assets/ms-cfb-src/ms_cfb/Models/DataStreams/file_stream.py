import os
from ms_cfb.Models.DataStreams.stream_base import StreamBase
from typing import BinaryIO, TypeVar


T = TypeVar('T', bound='FileStream')


class FileStream(StreamBase):

    def __init__(self: T, file_path: str) -> None:
        super(FileStream, self).__init__()
        self._data = file_path

    def stream_size(self: T) -> int:
        """
        From StreamBase
        """
        return os.stat(self._data).st_size

    def _extend_data(self: T, data: bytes) -> None:
        """
        From StreamBase
        Add new data to the file
        """
        f = open(self._data, "ab")
        f.write(data)

    def to_file(self: T, target: BinaryIO) -> None:
        with open(self._data, "rb") as source:
            data = source.read()
        target.write(data)
        length = len(data)
        if length % self._storage_sector_size == 0:
            mod = self._storage_sector_size
        else:
            mod = length % self._storage_sector_size
        fill = (self._storage_sector_size - mod) // len(self._padding)
        target.write(self._padding * fill)
