import io
from ms_cfb.Models.Filesystems.filesystem_base import FilesystemBase
from typing import BinaryIO, TypeVar


T = TypeVar('T', bound='FatFilesystem')


class FatFilesystem(FilesystemBase):

    def __init__(self: T, size: int) -> None:
        super().__init__(size)
        self._next_free_sector = 1

    def _addresses_per_sector(self: T) -> int:
        return self._sector_size // 4

    def get_fat_sectors(self: T) -> list:
        number = self.count_fat_chain_sectors()
        addresses_per_sector = self._addresses_per_sector()
        return [i * addresses_per_sector for i in range(number)]

    def get_chain(self: T) -> list:
        """
        Need to add support for DIFAT
        """
        chain = super().get_chain()
        if len(chain) == 0:
            chain = [0xFFFFFFFD]
        else:
            addresses_per_sector = self._sector_size // 4
            num = (len(self) - 1) // addresses_per_sector + 1
            for i in range(num):
                chain[i * 0x80] = 0xFFFFFFFD
        return chain

    def _reserve_next_free_sector(self: T) -> int:
        if self._next_free_sector % 0x80 == 0:
            self._next_free_sector += 1
        sector = self._next_free_sector
        self._next_free_sector += 1
        return sector

    def reserve_sector(self: T) -> int:
        return self._reserve_next_free_sector()

    def count_fat_chain_sectors(self: T) -> int:
        """
        How many fat chain sectors are needed to express the chain?
        """
        return (self._next_free_sector - 1) // self._addresses_per_sector() + 1

    def to_file(self: T, target: BinaryIO) -> None:
        self.write_streams(target)
        chain_buffer = io.BytesIO()
        self.write_chain(chain_buffer)
        chain_data = chain_buffer.getvalue()
        chain_data += b'\xff' * (-len(chain_data) % self._sector_size)
        for index, sector in enumerate(self.get_fat_sectors()):
            start = index * self._sector_size
            target.seek(sector * self._sector_size)
            target.write(chain_data[start:start + self._sector_size])
