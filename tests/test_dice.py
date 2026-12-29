from backend.services.dice_service import roll_dice


def test_roll_dice_valid():
    # Test simple roll
    result = roll_dice("1d20")
    assert 1 <= result["total"] <= 20
    assert len(result["rolls"]) == 1

    # Test with modifier
    result = roll_dice("1d20+5")
    assert 6 <= result["total"] <= 25
    assert result["modifier"] == 5

    # Test multiple dice
    result = roll_dice("2d8-2")
    assert 0 <= result["total"] <= 14
    assert len(result["rolls"]) == 2
    assert result["modifier"] == -2


def test_roll_dice_invalid_falls_back_to_d20():
    result = roll_dice("not a dice")
    assert result["num_dice"] == 1
    assert result["sides"] == 20
    assert 1 <= result["total"] <= 20


def test_guaranteed_roll(mocker):
    mocker_randint = mocker.patch("backend.services.dice_service.random.randint")
    mocker_randint.return_value = 20

    result = roll_dice("1d20+5")

    assert result["total"] == 25
    assert result["modifier"] == 5
    assert result["rolls"] == [20]
    assert result["is_nat20"] is True
