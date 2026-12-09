import io
from ms_cfb.Models.DataStreams.stream_base import StreamBase
from typing import BinaryIO, MutableSequence, TypeVar


T = TypeVar('T', bound='FilesystemBase')


class FilesystemBase:
    """
    A Filesystem consists of a file chain and series of streams. The file
    chain, or allocation table, indicates where the pieces for each stream are
    located in the data, and in what order.
    """
    def __init__(self: T, size: int) -> None:
        # The number of bytes in each sector
        self._sector_size = size

        # The next available sector on the chain
        self._next_free_sector = 0

        # Each stream begins at the start of a sector and is padded to fill
        # the end of a sector.
        self._streams: MutableSequence = []

    def __len__(self: T) -> int:
        return self._next_free_sector

    def get_sector_size(self: T) -> int:
        """
        Get the number of bytes in each sector
        """
        return self._sector_size

    def get_chain(self: T) -> list:
        """
        Express the sector chain as a list of ints
        """
        chain: list = []
        for stream in self._streams:
            sectors = stream.get_sectors()
            max = sectors[-1]
            if max >= len(chain):
                number = max - len(chain) + 1
                chain.extend([0] * number)
            for i in range(len(sectors)):
                sectornum = sectors[i]
                if sectors[i] == max:
                    chain[sectornum] = 0xFFFFFFFE
                else:
                    chain[sectornum] = sectors[i + 1]

        return chain

    def extend_chain(self: T, stream: 'StreamBase', number: int) -> None:
        """
        Reserve the provided number of sectors for the specified stream.
        """
        sector_list = []
        for i in range(number):
            sector_list.append(self._reserve_next_free_sector())
        stream.set_additional_sectors(sector_list)

    def update_stream_sectors(self: T) -> None:
        for stream in self._streams:
            self.request_new_sectors(stream)

    def request_new_sectors(self: T, stream: 'StreamBase') -> None:
        """
        The size of the stream has changed, based on the new size, are
        additional sectors needed?
        """
        size = stream.stream_size()
        have = len(stream.get_sectors())
        if (have * self._sector_size) < size:
            needed = (size - 1) // self._sector_size + 1
            self.extend_chain(stream, needed - have)

    def add_stream(self: T, stream: 'StreamBase') -> None:
        sector = self._start_new_chain()
        stream.set_start_sector(sector)
        sectors_needed = (stream.stream_size() - 1) // self._sector_size
        sectors_needed = max(sectors_needed, 0)
        if sectors_needed > 0:
            self.extend_chain(stream, sectors_needed)
        self._streams.append(stream)

    def write_chain(self: T, target: BinaryIO) -> None:
        """
        write the chain list to a binary stream.
        """
        chain = self.get_chain()
        # Each address is 4 bytes
        for address in chain:
            target.write(address.to_bytes(4, "little"))

    def write_streams(self: T, target: BinaryIO) -> None:
        num_sectors = len(self)
        target.write(b'\x02' * num_sectors * self._sector_size)
        for stream in self._streams:
            sector_list = stream.get_sectors()
            buffer = io.BytesIO()
            stream.to_file(buffer)
            data = buffer.getvalue()
            for index in range(len(sector_list)):
                sector = sector_list[index]
                sector_data = data[index * self._sector_size:
                                   (index + 1) * self._sector_size]
                target.seek(sector * self._sector_size)
                target.write(sector_data)

    # Private Methods

    def _reserve_next_free_sector(self: T) -> int:
        sector = self._next_free_sector
        self._next_free_sector += 1
        return sector

    def _start_new_chain(self: T) -> int:
        # Increase the necessary chain resources by one address
        new_sector = self._reserve_next_free_sector()
        return new_sector
