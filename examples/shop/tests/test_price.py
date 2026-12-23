import unittest
from price import total


class Total(unittest.TestCase):
    def test_no_discount_under_ten(self):
        self.assertEqual(total([(20, 9)]), 180)

    def test_ten_percent_off_from_ten_pieces(self):
        self.assertEqual(total([(20, 10)]), 180)


if __name__ == "__main__":
    unittest.main()
